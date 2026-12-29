import { cacheKey } from "./cache.mjs";
import { gatewayHeaders, resolveGateway } from "./gateway.mjs";
import {
  protectText,
  restoreText,
  unwrapTranslatedText,
  wrapSourceText,
} from "./protect.mjs";

const LEADING_THINK_RE = /^<(think|thinking|thought)>[\s\S]*?<\/\1>\s*/i;

function resolveExternalChatUrl(endpoint) {
  const clean = String(endpoint || "").trim().replace(/\/+$/, "");
  if (!clean) return "";
  if (/\/chat\/completions$/i.test(clean)) return clean;
  if (/\/v1$/i.test(clean)) return `${clean}/chat/completions`;
  return `${clean}/v1/chat/completions`;
}

function stripLeadingThink(text) {
  let out = String(text ?? "");
  while (LEADING_THINK_RE.test(out)) {
    out = out.replace(LEADING_THINK_RE, "");
  }
  return out;
}

function extractChatContent(payload) {
  const choice = payload?.choices?.[0];
  const msg = choice?.message;
  if (!msg) return "";
  if (typeof msg.content === "string") return msg.content;
  if (Array.isArray(msg.content)) {
    return msg.content
      .filter((p) => p && typeof p.text === "string")
      .map((p) => p.text)
      .join("");
  }
  return "";
}

function allPlaceholdersIntact(translated, tokens) {
  for (const { placeholder } of tokens) {
    if (!translated.includes(placeholder)) return false;
  }
  return true;
}

export class TranslatorEngine {
  constructor({ cache, fetchImpl = fetch, gatewayOpts = {} } = {}) {
    this.cache = cache;
    this.fetchImpl = fetchImpl;
    this.gatewayOpts = gatewayOpts;
    this.inFlight = new Map();
    this.recentLogs = [];
    this.counters = {
      requests: 0,
      translatedSegments: 0,
      cachedSegments: 0,
      fallbackSegments: 0,
      errors: 0,
    };
  }

  recordLog(entry) {
    this.recentLogs.unshift({
      at: new Date().toISOString(),
      ...entry,
    });
    if (this.recentLogs.length > 50) {
      this.recentLogs.length = 50;
    }
  }

  getStats() {
    return {
      counters: { ...this.counters },
      cache: this.cache ? this.cache.stats() : null,
      recent: this.recentLogs.slice(0, 30),
    };
  }

  async translateText(text, config, { signal, targetLabel = "", bypassCache = false } = {}) {
    const original = String(text ?? "");
    const { protectedText, tokens, needsTranslation } = protectText(original);
    if (!needsTranslation) {
      return { text: original, translated: false, cached: false, ms: 0 };
    }

    const tr = config?.translator || {};
    const translatorModel = String(tr.model || "").trim();
    if (!translatorModel) {
      this.counters.fallbackSegments += 1;
      return {
        text: original,
        translated: false,
        cached: false,
        ms: 0,
        warning: "Translator model is not configured",
      };
    }

    const prompt = String(config.prompt || "");
    const key = cacheKey({
      model: `${tr.mode || "gateway"}:${translatorModel}`,
      prompt,
      source: protectedText,
    });

    if (!bypassCache && config.cacheEnabled !== false && this.cache) {
      this.cache.setMaxEntries(config.cacheMaxEntries);
      const hit = this.cache.get(key);
      if (hit !== undefined) {
        this.counters.cachedSegments += 1;
        return {
          text: restoreText(hit, tokens),
          translated: true,
          cached: true,
          ms: 0,
        };
      }
    }

    const run = async () => {
      const started = Date.now();
      let url;
      let headers;

      if (tr.mode === "external") {
        url = resolveExternalChatUrl(tr.endpoint);
        if (!url) throw new Error("External translator endpoint is empty");
        headers = {
          "content-type": "application/json",
          "user-agent": "magpie-translate-bridge/0.1.0",
        };
        if (tr.apiKey) headers.authorization = `Bearer ${tr.apiKey}`;
      } else {
        const base = await resolveGateway(this.gatewayOpts, this.fetchImpl);
        url = `${base}/v1/chat/completions`;
        headers = gatewayHeaders(
          {
            "x-translate-bridge-internal": "1",
          },
          this.gatewayOpts,
        );
      }

      const timeoutMs = Number(tr.timeoutMs) || 30000;
      const timeoutSignal = AbortSignal.timeout(timeoutMs);
      const combinedSignal = signal
        ? AbortSignal.any([signal, timeoutSignal])
        : timeoutSignal;

      const reqBody = {
        model: translatorModel,
        stream: false,
        temperature: tr.temperature ?? 0,
        messages: [
          { role: "system", content: prompt },
          { role: "user", content: wrapSourceText(protectedText) },
        ],
      };

      const res = await this.fetchImpl(url, {
        method: "POST",
        headers,
        body: JSON.stringify(reqBody),
        signal: combinedSignal,
      });

      if (!res.ok) {
        const errText = await res.text().catch(() => "");
        throw new Error(`Translator HTTP ${res.status}: ${errText.slice(0, 240)}`);
      }

      const data = await res.json();
      const rawOut = extractChatContent(data);
      const cleaned = unwrapTranslatedText(stripLeadingThink(rawOut));
      const ms = Date.now() - started;

      if (!cleaned) {
        throw new Error("Translator returned empty content");
      }

      if (!allPlaceholdersIntact(cleaned, tokens)) {
        this.counters.fallbackSegments += 1;
        this.recordLog({
          status: "fallback",
          reason: "placeholder-damaged",
          translator: translatorModel,
          target: targetLabel,
          ms,
          sourcePreview: original.slice(0, 120),
          resultPreview: cleaned.slice(0, 120),
        });
        return {
          text: original,
          translated: false,
          cached: false,
          ms,
          warning: "Protected placeholder was altered; kept original text",
        };
      }

      if (!bypassCache && config.cacheEnabled !== false && this.cache) {
        this.cache.set(key, cleaned);
      }

      const restored = restoreText(cleaned, tokens);
      this.counters.translatedSegments += 1;
      this.recordLog({
        status: "ok",
        translator: translatorModel,
        target: targetLabel,
        ms,
        sourcePreview: original.slice(0, 120),
        resultPreview: restored.slice(0, 120),
      });
      return { text: restored, translated: true, cached: false, ms };
    };

    if (!bypassCache && this.inFlight.has(key)) {
      const shared = await this.inFlight.get(key);
      return {
        ...shared,
        text: shared.translated ? restoreText(shared._cleaned, tokens) : original,
      };
    }

    const promise = run()
      .then((res) => {
        if (res.translated) {
          // Keep cleaned form for concurrent callers with same protectedText
          const cleanedHit = this.cache?.get?.(key);
          return { ...res, _cleaned: cleanedHit ?? res.text };
        }
        return res;
      })
      .finally(() => {
        this.inFlight.delete(key);
      });

    if (!bypassCache) this.inFlight.set(key, promise);

    try {
      const res = await promise;
      const { _cleaned, ...pub } = res;
      return pub;
    } catch (err) {
      this.counters.errors += 1;
      this.counters.fallbackSegments += 1;
      const msg = err instanceof Error ? err.message : String(err);
      this.recordLog({
        status: "error",
        reason: msg.slice(0, 200),
        translator: translatorModel,
        target: targetLabel,
        ms: 0,
        sourcePreview: original.slice(0, 120),
        resultPreview: "",
      });
      return {
        text: original,
        translated: false,
        cached: false,
        ms: 0,
        error: msg,
      };
    }
  }
}
