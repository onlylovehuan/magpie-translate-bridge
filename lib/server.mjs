import { execFile, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  accessSync,
  constants as fsConstants,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import { homedir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_PORT,
  DEFAULT_TRANSLATION_PROMPT,
  PROVIDER_ID,
  PROVIDER_NAME,
  loadConfig,
  normalizeConfig,
  saveConfig,
} from "./config.mjs";
import { listGatewayModels, resolveGateway } from "./gateway.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const APP_HTML_PATH = join(__dirname, "..", "page", "app.html");
const PKG_VERSION = (() => {
  try {
    return JSON.parse(readFileSync(join(__dirname, "..", "package.json"), "utf8")).version || "0.1.0";
  } catch {
    return "0.1.0";
  }
})();
const TOKEN_HEADER = "x-mtb-token";

function isAllowedOrigin(origin) {
  if (!origin || origin === "null") return true;
  try {
    const u = new URL(origin);
    if (u.protocol !== "http:" && u.protocol !== "https:") return false;
    const h = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    return (
      h === "localhost" ||
      h.endsWith(".localhost") ||
      h === "::1" ||
      /^127\./.test(h) ||
      /^10\./.test(h) ||
      /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(h) ||
      /^192\.168\./.test(h) ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(h)
    );
  } catch {
    return false;
  }
}

function corsHeaders(req) {
  const origin = req?.headers?.origin;
  let allow = "null";
  if (origin === "null") {
    allow = "null";
  } else if (typeof origin === "string" && isAllowedOrigin(origin)) {
    allow = origin;
  }
  return {
    "access-control-allow-origin": allow,
    "access-control-allow-headers": `content-type, ${TOKEN_HEADER}`,
    "access-control-allow-methods": "GET, POST, OPTIONS",
    vary: "Origin",
  };
}

function readBody(req, limitBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > limitBytes) {
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8");
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error("Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(req, res, status, data) {
  const payload = JSON.stringify(data);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    ...corsHeaders(req),
  });
  res.end(payload);
}

function isExecutableFile(filePath, platform = process.platform) {
  if (!filePath || typeof filePath !== "string") return false;
  try {
    if (!existsSync(filePath)) return false;
    if (platform === "win32") return true;
    accessSync(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function detectParentMagpieBinary(platform = process.platform, ppid = process.ppid) {
  if (!ppid || ppid <= 1) return "";
  try {
    if (platform === "linux") {
      const exe = readlinkSync(`/proc/${ppid}/exe`);
      if (/magpie/i.test(basename(exe)) && isExecutableFile(exe, platform)) return exe;
    } else if (platform === "darwin") {
      const out = execFileSync("/bin/ps", ["-p", String(ppid), "-o", "comm="], {
        encoding: "utf8",
        timeout: 1500,
      }).trim();
      if (out && /magpie/i.test(basename(out)) && isExecutableFile(out, platform)) return out;
    }
  } catch {
    // ignore parent lookup failures
  }
  return "";
}

export function magpieBinaryCandidates({
  platform = process.platform,
  env = process.env,
  home = homedir(),
  startDir = __dirname,
  parentExe = "",
} = {}) {
  const out = [];
  const push = (p) => {
    if (p && typeof p === "string" && !out.includes(p)) out.push(p);
  };

  if (env.MAGPIE_CLI) push(String(env.MAGPIE_CLI).trim());
  if (parentExe) push(parentExe);

  if (platform === "darwin") {
    push("/Applications/magpie.app/Contents/MacOS/magpie");
    push("/Applications/Magpie.app/Contents/MacOS/magpie");
    push("/Applications/Magpie.app/Contents/MacOS/Magpie");
    push("/Applications/magpie.app/Contents/MacOS/Magpie");
    if (home) {
      push(join(home, "Applications", "magpie.app", "Contents", "MacOS", "magpie"));
      push(join(home, "Applications", "Magpie.app", "Contents", "MacOS", "magpie"));
      push(join(home, "Applications", "Magpie.app", "Contents", "MacOS", "Magpie"));
      push(join(home, ".local", "bin", "magpie"));
      push(join(home, "bin", "magpie"));
    }
    push("/opt/homebrew/bin/magpie");
    push("/usr/local/bin/magpie");
  } else if (platform === "win32") {
    const localApp = env.LOCALAPPDATA || (home ? join(home, "AppData", "Local") : "");
    if (localApp) {
      push(join(localApp, "Programs", "magpie", "magpie.exe"));
      push(join(localApp, "magpie", "magpie.exe"));
    }
    if (home) {
      push(join(home, ".local", "bin", "magpie.exe"));
      push(join(home, "scoop", "shims", "magpie.exe"));
    }
  } else {
    push("/usr/local/bin/magpie");
    push("/usr/bin/magpie");
    if (home) {
      push(join(home, ".local", "bin", "magpie"));
      push(join(home, "bin", "magpie"));
    }
  }

  // Portable layout: walk up from plugin folder looking for sibling magpie binary
  const binName = platform === "win32" ? "magpie.exe" : "magpie";
  try {
    let dir = startDir;
    for (let i = 0; i < 8; i++) {
      push(join(dir, binName));
      const up = dirname(dir);
      if (up === dir) break;
      dir = up;
    }
  } catch {
    // ignore
  }

  return out;
}

export function resolveMagpieBinary(opts = {}) {
  const platform = opts.platform || process.platform;
  const check = opts.existsFn || ((p) => isExecutableFile(p, platform));
  const parentExe =
    opts.parentExe !== undefined ? opts.parentExe : detectParentMagpieBinary(platform);

  const candidates = magpieBinaryCandidates({ ...opts, platform, parentExe });
  for (const cand of candidates) {
    if (check(cand)) return cand;
  }

  // Fallback for macOS app bundles with unexpected executable capitalization
  if (platform === "darwin" && !opts.existsFn) {
    const home = opts.home ?? homedir();
    const macDirs = [
      "/Applications/magpie.app/Contents/MacOS",
      "/Applications/Magpie.app/Contents/MacOS",
      home ? join(home, "Applications", "magpie.app", "Contents", "MacOS") : "",
      home ? join(home, "Applications", "Magpie.app", "Contents", "MacOS") : "",
    ].filter(Boolean);
    for (const dir of macDirs) {
      try {
        if (!existsSync(dir)) continue;
        const entries = readdirSync(dir);
        for (const name of entries) {
          if (/\.(dylib|so|plist)$/i.test(name)) continue;
          const full = join(dir, name);
          if (/magpie/i.test(name) && isExecutableFile(full, platform)) return full;
        }
      } catch {
        // ignore unreadable directory
      }
    }
  }

  return platform === "win32" ? "magpie.exe" : "magpie";
}

function loadOrCreateSessionToken(configDir) {
  if (!configDir) return randomBytes(18).toString("hex");
  const file = join(configDir, "translate-bridge.token");
  try {
    if (existsSync(file)) {
      const saved = readFileSync(file, "utf8").trim();
      if (/^[a-f0-9]{24,128}$/i.test(saved)) return saved;
    }
  } catch {
    // regenerate below
  }
  const fresh = randomBytes(18).toString("hex");
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, fresh + "\n", { mode: 0o600 });
  } catch {
    // keep in-memory token if config dir is read-only
  }
  return fresh;
}

function buildSyncEnv(env = process.env, platform = process.platform, home = homedir()) {
  if (platform === "win32") return env;
  const extra = [
    "/Applications/magpie.app/Contents/MacOS",
    "/Applications/Magpie.app/Contents/MacOS",
    "/opt/homebrew/bin",
    "/usr/local/bin",
    home ? join(home, ".local", "bin") : "",
  ].filter(Boolean);
  const current = String(env.PATH || "");
  const parts = current ? current.split(delimiter) : [];
  for (const dir of extra) {
    if (!parts.includes(dir)) parts.push(dir);
  }
  return { ...env, PATH: parts.join(delimiter) };
}

function runMagpieSync() {
  return new Promise((resolve) => {
    const bin = resolveMagpieBinary();
    const env = buildSyncEnv();
    execFile(bin, ["sync"], { timeout: 30000, env }, (err, stdout, stderr) => {
      if (err) {
        const detail = (stderr || err.message || "magpie sync failed").trim().slice(0, 240);
        resolve({
          synced: false,
          note: `${detail} (bin: ${bin})`,
        });
      } else {
        resolve({
          synced: true,
          note: (stdout || "ok").trim().slice(0, 240),
        });
      }
    });
  });
}

export function createSettingsHandler({ runtime, syncFn = runMagpieSync, sessionToken } = {}) {
  const token = sessionToken || loadOrCreateSessionToken(runtime?.configDir);

  return async function handle(req, res) {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const pathname = url.pathname;

    if (req.method === "OPTIONS") {
      res.writeHead(204, corsHeaders(req));
      res.end();
      return;
    }

    try {
      if (req.method === "GET" && (pathname === "/" || pathname === "/index.html")) {
        const html = readFileSync(APP_HTML_PATH, "utf8").replace(
          "__MTB_SESSION_TOKEN__",
          token,
        );
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
          ...corsHeaders(req),
        });
        res.end(html);
        return;
      }

      if (pathname.startsWith("/api/")) {
        const origin = req?.headers?.origin;
        if (origin && !isAllowedOrigin(origin)) {
          sendJson(req, res, 403, { error: "不允许的请求来源" });
          return;
        }
        // Only enforce session token on state-changing browser requests.
        // Read-only GET endpoints always succeed for allowed local origins and
        // return the latest sessionToken so kept-alive WebViews seamlessly recover
        // after plugin updates or host restarts without showing 403 errors.
        if (req.method !== "GET") {
          const given = req?.headers?.[TOKEN_HEADER];
          if ((origin || given) && given !== token) {
            sendJson(req, res, 403, { error: "页面会话已更新，正在自动重试", reload: true });
            return;
          }
        }
      }

      if (req.method === "GET" && pathname === "/api/state") {
        const config = loadConfig(runtime.configDir);
        const gatewayOpts = { configDir: runtime.configDir };
        let gatewayUrl = "";
        let models = [];
        let gatewayError = "";
        try {
          gatewayUrl = await resolveGateway(gatewayOpts, runtime.engine.fetchImpl);
          models = await listGatewayModels(gatewayOpts, runtime.engine.fetchImpl);
        } catch (err) {
          gatewayError = err instanceof Error ? err.message : String(err);
        }
        sendJson(req, res, 200, {
          providerId: PROVIDER_ID,
          providerName: PROVIDER_NAME,
          version: PKG_VERSION,
          sessionToken: token,
          config,
          defaults: {
            prompt: DEFAULT_TRANSLATION_PROMPT,
          },
          gatewayUrl,
          gatewayError,
          models,
          stats: runtime.engine.getStats(),
        });
        return;
      }

      if (req.method === "GET" && pathname === "/api/stats") {
        sendJson(req, res, 200, runtime.engine.getStats());
        return;
      }

      if (req.method === "POST" && pathname === "/api/config") {
        const incoming = await readBody(req);
        const saved = saveConfig(incoming, runtime.configDir);
        runtime.cache.setMaxEntries(saved.cacheMaxEntries);
        const sync = await syncFn();
        sendJson(req, res, 200, {
          ok: true,
          config: saved,
          synced: sync.synced,
          syncNote: sync.note,
        });
        return;
      }

      if (req.method === "POST" && pathname === "/api/sync") {
        const sync = await syncFn();
        sendJson(req, res, 200, { ok: sync.synced, ...sync });
        return;
      }

      if (req.method === "POST" && pathname === "/api/cache/clear") {
        runtime.cache.clear();
        sendJson(req, res, 200, { ok: true, stats: runtime.engine.getStats() });
        return;
      }

      if (req.method === "POST" && pathname === "/api/test-translate") {
        const payload = await readBody(req);
        const text = String(payload.text || "").trim();
        if (!text) {
          sendJson(req, res, 400, { ok: false, error: "请输入待测试的中文文本" });
          return;
        }
        const current = loadConfig(runtime.configDir);
        const merged = normalizeConfig({
          ...current,
          translator: payload.translator
            ? { ...current.translator, ...payload.translator }
            : current.translator,
          prompt: typeof payload.prompt === "string" && payload.prompt.trim()
            ? payload.prompt
            : current.prompt,
        });
        const result = await runtime.engine.translateText(text, merged, {
          bypassCache: true,
          targetLabel: "playground",
        });
        sendJson(req, res, 200, {
          ok: !result.error,
          original: text,
          translated: result.text,
          changed: result.translated,
          ms: result.ms,
          warning: result.warning || "",
          error: result.error || "",
        });
        return;
      }

      sendJson(req, res, 404, { error: "Not found" });
    } catch (err) {
      sendJson(req, res, 500, {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };
}

export async function startSettingsServer({
  port = DEFAULT_PORT,
  host = "127.0.0.1",
  runtime,
  syncFn,
}) {
  const handler = createSettingsHandler({ runtime, syncFn });
  const server = http.createServer(handler);

  const tryListen = () =>
    new Promise((resolve, reject) => {
      const onError = (err) => {
        server.off("listening", onListening);
        reject(err);
      };
      const onListening = () => {
        server.off("error", onError);
        const addr = server.address();
        resolve(typeof addr === "object" && addr ? addr.port : port);
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(port, host);
    });

  try {
    const actualPort = await tryListen();
    return { server, port: actualPort, listening: true };
  } catch (err) {
    if (err?.code === "EADDRINUSE") {
      // Old host may still be releasing the port during reload; retry in background.
      const retry = (attempt = 0) => {
        if (attempt >= 30) return;
        const timer = setTimeout(() => {
          tryListen().catch(() => retry(attempt + 1));
        }, 500);
        if (typeof timer.unref === "function") timer.unref();
      };
      retry();
      return { server, port, listening: false };
    }
    throw err;
  }
}
