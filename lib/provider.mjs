import {
  PROVIDER_ID,
  PROVIDER_NAME,
  VIRTUAL_BASE_URL,
  cacheFilePath,
  loadConfig,
  resolveMagpieConfigDir,
} from "./config.mjs";
import { TranslationCache } from "./cache.mjs";
import { gatewayHeaders, listGatewayModels, resolveGateway } from "./gateway.mjs";
import { PATHS, SDK, buildProviderModels } from "./models.mjs";
import { transformRequestBody } from "./transform.mjs";
import { TranslatorEngine } from "./translate.mjs";

const INTERNAL_HEADER = "x-translate-bridge-internal";

function detectProtocol(urlString) {
  try {
    const pathname = new URL(urlString).pathname;
    if (pathname.endsWith("/messages")) return "anthropic";
    if (pathname.endsWith("/responses")) return "responses";
    if (pathname.endsWith("/chat/completions")) return "chat";
  } catch {
    // ignore
  }
  return "";
}

function jsonError(status, type, message) {
  return new Response(
    JSON.stringify({
      type: "error",
      error: { type, message },
    }),
    {
      status,
      headers: { "content-type": "application/json" },
    },
  );
}

function findTarget(config, requestedModel) {
  const raw = String(requestedModel || "").trim();
  const stripped = raw.startsWith(`${PROVIDER_ID}/`)
    ? raw.slice(`${PROVIDER_ID}/`.length)
    : raw;
  return (config.targets || []).find(
    (t) =>
      t &&
      t.enabled !== false &&
      (t.alias === stripped || t.alias === raw || t.target === stripped),
  );
}

function buildForwardHeaders(incomingHeaders, protocol, gatewayOpts) {
  const base = gatewayHeaders({ [INTERNAL_HEADER]: "1" }, gatewayOpts);
  const out = new Headers(base);

  if (protocol === "anthropic") {
    const auth = out.get("authorization");
    if (auth && auth.startsWith("Bearer ")) {
      out.set("x-api-key", auth.slice("Bearer ".length));
    }
    out.set("anthropic-version", incomingHeaders.get("anthropic-version") || "2023-06-01");
    const beta = incomingHeaders.get("anthropic-beta");
    if (beta) out.set("anthropic-beta", beta);
  }

  for (const name of [
    "accept",
    "x-session-id",
    "x-magpie-session",
    "x-magpie-account",
    "x-claude-code-session-id",
  ]) {
    const val = incomingHeaders.get(name);
    if (val) out.set(name, val);
  }
  return out;
}

export function createBridgeRuntime({
  configDir = resolveMagpieConfigDir(),
  gatewayOpts = {},
  fetchImpl = fetch,
} = {}) {
  const cache = new TranslationCache({
    filePath: cacheFilePath(configDir),
    maxEntries: loadConfig(configDir).cacheMaxEntries,
  });
  const engine = new TranslatorEngine({
    cache,
    fetchImpl,
    gatewayOpts: { ...gatewayOpts, configDir },
  });

  async function discoverModels() {
    const config = loadConfig(configDir);
    let catalog = [];
    try {
      catalog = await listGatewayModels({ ...gatewayOpts, configDir }, fetchImpl);
    } catch {
      // Gateway might still be warming up during plugin init; build models with safe defaults.
    }
    return buildProviderModels(config, catalog);
  }

  async function handleVirtualFetch(input, init) {
    const request = new Request(input, init);
    if (request.headers.get(INTERNAL_HEADER) === "1") {
      return jsonError(
        400,
        "invalid_request_error",
        "Recursive translate-bridge call blocked to prevent an infinite loop.",
      );
    }

    const protocol = detectProtocol(request.url);
    if (!protocol || request.method !== "POST") {
      return jsonError(
        400,
        "invalid_request_error",
        `Unsupported translate-bridge endpoint or method: ${request.method} ${request.url}`,
      );
    }

    request.signal?.throwIfAborted?.();

    let body;
    try {
      body = await request.json();
    } catch {
      return jsonError(400, "invalid_request_error", "Request body must be valid JSON.");
    }

    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return jsonError(400, "invalid_request_error", "Expected a JSON object body.");
    }

    const config = loadConfig(configDir);
    const targetItem = findTarget(config, body.model);
    if (!targetItem) {
      const available = (config.targets || [])
        .filter((t) => t.enabled !== false)
        .map((t) => t.alias)
        .join(", ");
      return jsonError(
        404,
        "not_found_error",
        `Model "${body.model}" is not configured in ${PROVIDER_ID}. Available: ${available || "none (open the 前置翻译 settings page in Magpie to add models)"}.`,
      );
    }

    if (targetItem.target.startsWith(`${PROVIDER_ID}/`)) {
      return jsonError(
        400,
        "invalid_request_error",
        `Target "${targetItem.target}" points back to ${PROVIDER_ID} and is blocked.`,
      );
    }

    engine.counters.requests += 1;

    const { body: transformedBody } = await transformRequestBody({
      body,
      protocol,
      config,
      targetItem,
      engine,
      signal: request.signal,
    });

    transformedBody.model = targetItem.target;

    const gatewayBase = await resolveGateway({ ...gatewayOpts, configDir }, fetchImpl);
    const upstreamUrl = `${gatewayBase}/v1${PATHS[protocol]}`;
    const headers = buildForwardHeaders(request.headers, protocol, {
      ...gatewayOpts,
      configDir,
    });

    return fetchImpl(upstreamUrl, {
      method: "POST",
      headers,
      body: JSON.stringify(transformedBody),
      signal: request.signal,
    });
  }

  return {
    configDir,
    cache,
    engine,
    discoverModels,
    handleVirtualFetch,
    buildPluginHooks() {
      return {
        async config(cfg) {
          cfg.provider ??= {};
          const models = await discoverModels();
          cfg.provider[PROVIDER_ID] = {
            name: PROVIDER_NAME,
            npm: SDK.chat,
            api: VIRTUAL_BASE_URL,
            models,
          };
        },
        auth: {
          provider: PROVIDER_ID,
          single: true,
          methods: [
            {
              type: "api",
              keyless: true,
              label: "免登录启用（直接接入本机 Magpie 网关模型）",
              placeholder: "local",
              async authorize() {
                return { type: "success", key: "local" };
              },
            },
          ],
          async loader(getAuth) {
            const auth = await getAuth();
            if (!auth) return {};
            return {
              baseURL: VIRTUAL_BASE_URL,
              apiKey: "local",
              fetch: handleVirtualFetch,
            };
          },
          async usage() {
            return { plan: "Translate Bridge (Local)", windows: [] };
          },
        },
        provider: {
          id: PROVIDER_ID,
          async models() {
            return discoverModels();
          },
        },
      };
    },
  };
}
