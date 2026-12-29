import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PROVIDER_ID, resolveMagpieConfigDir } from "./config.mjs";

const FALLBACK_GATEWAYS = ["http://127.0.0.1:3425", "http://127.0.0.1:13430"];

function normalizeAddrToUrl(addr) {
  if (!addr) return "";
  const raw = String(addr).trim();
  if (/^https?:\/\//i.test(raw)) return raw.replace(/\/+$/, "");
  const fixed = raw.replace(/^(0\.0\.0\.0|\[::\]|\*):/, "127.0.0.1:");
  if (/^(\[[0-9a-f:.]+\]|[\w.-]+):\d+$/i.test(fixed)) return `http://${fixed}`;
  return "";
}

function readGatewayJson(file) {
  try {
    const data = JSON.parse(readFileSync(file, "utf8"));
    return normalizeAddrToUrl(data?.addr);
  } catch {
    return "";
  }
}

function readSettingsPort(file) {
  try {
    const data = JSON.parse(readFileSync(file, "utf8"));
    const port = Number(data && (data.port ?? data.gatewayPort ?? data.listen));
    if (Number.isFinite(port) && port > 0 && port < 65536) {
      return `http://127.0.0.1:${port}`;
    }
  } catch {
    // ignore invalid or missing settings.json
  }
  return "";
}

export function gatewayCandidates(opts = {}) {
  const out = [];
  const push = (u) => {
    const normalized = normalizeAddrToUrl(u);
    if (normalized && !out.includes(normalized)) out.push(normalized);
  };

  push(opts.gateway || process.env.MAGPIE_TRANSLATE_BRIDGE_GATEWAY);
  push(process.env.MAGPIE_ADDR);

  const cfgDir = opts.configDir || resolveMagpieConfigDir();
  push(readGatewayJson(join(cfgDir, "gateway.json")));
  push(readSettingsPort(join(cfgDir, "settings.json")));

  // Portable layout fallback: walk upwards for data/settings.json
  try {
    let dir = dirname(fileURLToPath(import.meta.url));
    for (let i = 0; i < 10; i++) {
      const gw = join(dir, "data", "gateway.json");
      const st = join(dir, "data", "settings.json");
      if (existsSync(gw)) push(readGatewayJson(gw));
      if (existsSync(st)) {
        push(readSettingsPort(st));
        break;
      }
      const up = dirname(dir);
      if (up === dir) break;
      dir = up;
    }
  } catch {
    // ignore
  }

  push(readGatewayJson(join(homedir(), ".config", "magpie", "gateway.json")));
  push(readSettingsPort(join(homedir(), ".config", "magpie", "settings.json")));
  for (const fallback of FALLBACK_GATEWAYS) push(fallback);
  return out;
}

export function readCallerKey(opts = {}) {
  if (opts.apiKey) return String(opts.apiKey).trim();
  const fromEnv =
    process.env.MAGPIE_TRANSLATE_BRIDGE_GATEWAY_KEY ||
    process.env.MAGPIE_API_KEY ||
    process.env.MAGPIE_GATEWAY_KEY;
  if (fromEnv && String(fromEnv).trim()) return String(fromEnv).trim();

  const cfgDir = opts.configDir || resolveMagpieConfigDir();
  try {
    const list = JSON.parse(readFileSync(join(cfgDir, "caller-keys.json"), "utf8"));
    if (Array.isArray(list)) {
      const hit =
        list.find((k) => k?.secret && k.name) || list.find((k) => k?.secret);
      if (hit?.secret) return String(hit.secret).trim();
    }
  } catch {
    // ignore
  }

  try {
    const settings = JSON.parse(readFileSync(join(cfgDir, "settings.json"), "utf8"));
    if (typeof settings?.lanKey === "string" && settings.lanKey.trim()) {
      return settings.lanKey.trim();
    }
  } catch {
    // ignore
  }

  return "magpie-translate-bridge";
}

export function gatewayHeaders(extra = {}, opts = {}) {
  const key = readCallerKey(opts);
  const headers = {
    "content-type": "application/json",
    "user-agent": "magpie-translate-bridge/0.1.0",
    ...extra,
  };
  if (key && !headers.authorization && !headers["x-api-key"]) {
    headers.authorization = `Bearer ${key}`;
  }
  return headers;
}

let cachedBase = { url: "", at: 0 };

export function resetGatewayCache() {
  cachedBase = { url: "", at: 0 };
}

export async function resolveGateway(opts = {}, fetchImpl = fetch) {
  if (!opts.force && cachedBase.url && Date.now() - cachedBase.at < 30_000) {
    return cachedBase.url;
  }
  const cands = gatewayCandidates(opts);
  for (const base of cands) {
    try {
      const res = await fetchImpl(`${base}/v1/models`, {
        headers: gatewayHeaders({}, opts),
        signal: AbortSignal.timeout(2500),
      });
      if (res.ok) {
        cachedBase = { url: base, at: Date.now() };
        return base;
      }
    } catch {
      // try next candidate
    }
  }
  return cands[0] || FALLBACK_GATEWAYS[0];
}

export function normalizeGatewayModel(m) {
  const id = String(m?.id || "").trim();
  if (!id) return null;
  const slash = id.indexOf("/");
  const prefix = slash > 0 ? id.slice(0, slash) : "";
  const isGroup =
    prefix === "group" ||
    id.includes("/group/") ||
    m?.owned_by === "group";
  const efforts = Array.isArray(m?.reasoning_levels) && m.reasoning_levels.length
    ? m.reasoning_levels.map(String)
    : Array.isArray(m?.supported_reasoning_levels)
      ? m.supported_reasoning_levels.map((x) => String(x?.effort || "")).filter(Boolean)
      : [];
  const inputModalities = Array.isArray(m?.modalities?.input)
    ? m.modalities.input
    : Array.isArray(m?.input_modalities)
      ? m.input_modalities
      : [];
  const outputModalities = Array.isArray(m?.modalities?.output)
    ? m.modalities.output
    : Array.isArray(m?.output_modalities)
      ? m.output_modalities
      : ["text"];
  return {
    id,
    name: String(m?.display_name || m?.magpie_label || m?.name || id),
    provider: prefix || String(m?.owned_by || "other"),
    owner: String(m?.owned_by || m?.provider_source_id || prefix || ""),
    isGroup,
    reasoning: Boolean(m?.reasoning) || efforts.length > 0,
    efforts,
    context: Number(m?.context_window || m?.max_input_tokens || m?.context_length || 0) || 0,
    output: Number(m?.max_output_tokens || 0) || 0,
    images: inputModalities.includes("image"),
    inputModalities: inputModalities.length ? inputModalities : ["text"],
    outputModalities: outputModalities.length ? outputModalities : ["text"],
  };
}

export async function listGatewayModels(opts = {}, fetchImpl = fetch) {
  const base = await resolveGateway(opts, fetchImpl);
  const res = await fetchImpl(`${base}/v1/models`, {
    headers: gatewayHeaders({}, opts),
    signal: opts.signal || AbortSignal.timeout(8000),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`Gateway /v1/models returned ${res.status}: ${text.slice(0, 240)}`);
  }
  const data = await res.json();
  const list = Array.isArray(data?.data) ? data.data : Array.isArray(data) ? data : [];
  return list
    .map(normalizeGatewayModel)
    .filter((m) => m && !m.id.startsWith(`${PROVIDER_ID}/`));
}
