import { PROVIDER_ID, VIRTUAL_BASE_URL } from "./config.mjs";

export const SDK = {
  chat: "@ai-sdk/openai-compatible",
  responses: "@ai-sdk/openai",
  anthropic: "@ai-sdk/anthropic",
};

export const PATHS = {
  chat: "/chat/completions",
  responses: "/responses",
  anthropic: "/messages",
};

export function pickProtocol(targetItem) {
  const declared = targetItem?.protocol || "auto";
  if (declared === "anthropic" || declared === "chat" || declared === "responses") {
    return declared;
  }
  const target = String(targetItem?.target || "").toLowerCase();
  if (/(^|[/-])(claude|opus|sonnet|haiku)([/-]|$)/.test(target)) {
    return "anthropic";
  }
  return "chat";
}

function buildModalities(values, fallbackImage = true) {
  const set = new Set(Array.isArray(values) && values.length ? values : ["text"]);
  if (fallbackImage) set.add("image");
  return {
    text: set.has("text") || true,
    image: set.has("image"),
    audio: set.has("audio"),
    video: set.has("video"),
    pdf: set.has("pdf"),
  };
}

export function buildProviderModels(config, gatewayCatalog = []) {
  const byId = new Map();
  for (const m of Array.isArray(gatewayCatalog) ? gatewayCatalog : []) {
    if (m && m.id) byId.set(m.id, m);
  }

  const result = {};
  for (const item of config?.targets || []) {
    if (!item || item.enabled === false || !item.alias || !item.target) continue;
    const upstream = byId.get(item.target);
    const protocol = pickProtocol(item);
    const efforts = upstream?.efforts?.length ? upstream.efforts : [];
    const inputModalities = upstream
      ? buildModalities(upstream.inputModalities, true)
      : buildModalities(["text", "image"], true);
    const outputModalities = buildModalities(
      upstream?.outputModalities || ["text"],
      false,
    );

    const context = upstream?.context || 200000;
    const output = upstream?.output || 64000;
    const displayName =
      item.displayName ||
      `${upstream?.name || item.target} (中→英)`;

    result[item.alias] = {
      id: item.alias,
      providerID: PROVIDER_ID,
      name: displayName,
      api: {
        id: item.alias,
        url: VIRTUAL_BASE_URL,
        npm: SDK[protocol],
      },
      limit: {
        context,
        input: context,
        output,
      },
      capabilities: {
        temperature: true,
        reasoning: Boolean(upstream?.reasoning) || efforts.length > 0,
        attachment: true,
        toolcall: true,
        input: inputModalities,
        output: outputModalities,
        interleaved: false,
      },
      cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
      variants: Object.fromEntries(
        efforts.map((effort) => [effort, { reasoningEffort: effort }]),
      ),
      options: {},
      headers: {},
      status: "active",
      release_date: "",
    };
  }
  return result;
}
