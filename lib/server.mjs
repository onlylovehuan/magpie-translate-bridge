import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import http from "node:http";
import { dirname, join } from "node:path";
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
const TOKEN_HEADER = "x-mtb-token";

function corsHeaders(req) {
  const origin = req?.headers?.origin;
  let allow = "null";
  if (origin === "null") {
    allow = "null";
  } else if (typeof origin === "string" && /^https?:\/\//i.test(origin)) {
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

function runMagpieSync() {
  return new Promise((resolve) => {
    const bin = process.env.MAGPIE_CLI || "magpie";
    execFile(bin, ["sync"], { timeout: 12000 }, (err, stdout, stderr) => {
      if (err) {
        resolve({
          synced: false,
          note: (stderr || err.message || "magpie sync failed").trim().slice(0, 240),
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
  const token = sessionToken || randomBytes(18).toString("hex");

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
        const given = req?.headers?.[TOKEN_HEADER];
        if (given && given !== token) {
          sendJson(req, res, 403, { error: "页面会话已过期，请刷新页面后重试", reload: true });
          return;
        }
        // Require session token for state-mutating browser requests when Origin header is present
        if (req.method !== "GET" && req?.headers?.origin && given !== token) {
          sendJson(req, res, 403, { error: "缺少页面会话口令，请刷新页面后重试", reload: true });
          return;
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
