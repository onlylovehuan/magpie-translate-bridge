import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { TranslationCache } from "../lib/cache.mjs";
import {
  CHINESE_REPLY_INSTRUCTION,
  DEFAULT_TRANSLATION_PROMPT,
  PROVIDER_ID,
  VIRTUAL_BASE_URL,
  defaultConfig,
  saveConfig,
} from "../lib/config.mjs";
import { protectText, restoreText, unwrapTranslatedText } from "../lib/protect.mjs";
import { createBridgeRuntime } from "../lib/provider.mjs";
import { createSettingsHandler, resolveMagpieBinary } from "../lib/server.mjs";
import { transformRequestBody } from "../lib/transform.mjs";
import { TranslatorEngine } from "../lib/translate.mjs";

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), "mtb-test-"));
}

test("protectText preserves code blocks, inline code, and system tags while detecting Chinese", () => {
  const input = [
    "<system-reminder>不要翻译这里的内容</system-reminder>",
    "请检查 `src/main.ts` 里的函数：",
    "```ts",
    "// 中文注释不能动",
    "const msg = '你好';",
    "```",
    "然后帮我优化性能。",
  ].join("\n");

  const { protectedText, tokens, needsTranslation } = protectText(input);
  assert.equal(needsTranslation, true);
  assert.equal(tokens.length, 3);
  assert.ok(!protectedText.includes("不要翻译这里的内容"));
  assert.ok(!protectedText.includes("src/main.ts"));
  assert.ok(!protectedText.includes("中文注释不能动"));
  assert.ok(protectedText.includes("请检查"));

  const fakeTranslated = protectedText
    .replace("请检查", "Please inspect")
    .replace("里的函数：", "for the function:")
    .replace("然后帮我优化性能。", "Then help me optimize performance.");

  const restored = restoreText(fakeTranslated, tokens);
  assert.ok(restored.includes("<system-reminder>不要翻译这里的内容</system-reminder>"));
  assert.ok(restored.includes("`src/main.ts`"));
  assert.ok(restored.includes("// 中文注释不能动"));
  assert.ok(restored.includes("Please inspect"));
});

test("pure English text skips translation completely", () => {
  const { needsTranslation } = protectText("Refactor `app.ts` and keep tests green.");
  assert.equal(needsTranslation, false);
});

test("unwrapTranslatedText strips accidental wrapper tags", () => {
  assert.equal(
    unwrapTranslatedText("<source_text>\nTranslate this\n</source_text>"),
    "Translate this",
  );
  assert.equal(
    unwrapTranslatedText("<translation>Hello world</translation>"),
    "Hello world",
  );
});

test("Anthropic multimodal request translates only Chinese user text and preserves images, tool_result, and cache_control", async () => {
  const tmp = makeTempDir();
  try {
    const translatorCalls = [];
    const fakeFetch = async (url, init) => {
      const payload = JSON.parse(init.body);
      translatorCalls.push(payload);
      const userMsg = payload.messages[1].content;
      const translated = userMsg
        .replace(/<\/?source_text>/g, "")
        .trim()
        .replace("请看这张截图并解释报错", "Please look at this screenshot and explain the error");
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: `<think>hidden reasoning</think>${translated}` } }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const cache = new TranslationCache({ filePath: join(tmp, "cache.json") });
    const engine = new TranslatorEngine({
      cache,
      fetchImpl: fakeFetch,
      gatewayOpts: { gateway: "http://127.0.0.1:19999", configDir: tmp },
    });

    const config = {
      ...defaultConfig(),
      translator: {
        ...defaultConfig().translator,
        model: "deepseek/deepseek-chat",
      },
      replyInChinese: false,
    };

    const imageBlock = {
      type: "image",
      source: {
        type: "base64",
        media_type: "image/png",
        data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      },
    };
    const toolResultBlock = {
      type: "tool_result",
      tool_use_id: "toolu_1",
      content: "工具返回的中文日志不要翻译",
    };

    const originalBody = {
      model: "claude-opus-4-6",
      system: [{ type: "text", text: "You are Claude.", cache_control: { type: "ephemeral" } }],
      messages: [
        {
          role: "user",
          content: [
            imageBlock,
            { type: "text", text: "请看这张截图并解释报错 `TypeError`" },
            toolResultBlock,
          ],
        },
        {
          role: "assistant",
          content: [{ type: "text", text: "之前助手的中文回复不动" }],
        },
      ],
    };

    const { body: firstOut, stats } = await transformRequestBody({
      body: originalBody,
      protocol: "anthropic",
      config,
      targetItem: { target: "claude/claude-opus-4-6", replyInChinese: "inherit" },
      engine,
    });

    assert.equal(translatorCalls.length, 1);
    assert.equal(stats.preservedImages, 1);
    assert.equal(stats.translatedSegments, 1);
    // Image and tool_result preserved verbatim by reference
    assert.strictEqual(firstOut.messages[0].content[0], imageBlock);
    assert.strictEqual(firstOut.messages[0].content[2], toolResultBlock);
    assert.equal(
      firstOut.messages[0].content[1].text,
      "Please look at this screenshot and explain the error `TypeError`",
    );
    // Assistant message untouched
    assert.equal(firstOut.messages[1].content[0].text, "之前助手的中文回复不动");
    // Default replyInChinese=false leaves system untouched
    assert.equal(firstOut.system.length, 1);

    // Second turn with same history hits cache and makes zero extra translation calls
    const { body: secondOut, stats: secondStats } = await transformRequestBody({
      body: originalBody,
      protocol: "anthropic",
      config,
      targetItem: { target: "claude/claude-opus-4-6", replyInChinese: "on" },
      engine,
    });
    assert.equal(translatorCalls.length, 1);
    assert.equal(secondStats.cachedSegments, 1);
    assert.equal(
      secondOut.messages[0].content[1].text,
      firstOut.messages[0].content[1].text,
    );
    // When target overrides replyInChinese="on", hint appended without touching cache_control block
    assert.equal(secondOut.system.length, 2);
    assert.deepEqual(secondOut.system[0].cache_control, { type: "ephemeral" });
    assert.equal(secondOut.system[1].text, CHINESE_REPLY_INSTRUCTION);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("OpenAI Chat & Responses multimodal requests keep images untouched and translate only text", async () => {
  const tmp = makeTempDir();
  try {
    const fakeFetch = async (_url, init) => {
      const payload = JSON.parse(init.body);
      const raw = payload.messages[1].content.replace(/<\/?source_text>/g, "").trim();
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: raw.replace("分析这张图", "Analyze this image") } }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };
    const cache = new TranslationCache({ filePath: join(tmp, "cache.json") });
    const engine = new TranslatorEngine({
      cache,
      fetchImpl: fakeFetch,
      gatewayOpts: { gateway: "http://127.0.0.1:19999", configDir: tmp },
    });
    const config = {
      ...defaultConfig(),
      translator: { ...defaultConfig().translator, model: "deepseek/deepseek-chat" },
    };

    const imgPart = { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } };
    const chatReq = {
      model: "group-my-group",
      messages: [
        { role: "user", content: [imgPart, { type: "text", text: "分析这张图" }] },
      ],
    };
    const { body: chatOut } = await transformRequestBody({
      body: chatReq,
      protocol: "chat",
      config,
      targetItem: { target: "group/my-group", replyInChinese: "inherit" },
      engine,
    });
    assert.strictEqual(chatOut.messages[0].content[0], imgPart);
    assert.equal(chatOut.messages[0].content[1].text, "Analyze this image");

    const respImg = { type: "input_image", image_url: "data:image/png;base64,BBBB" };
    const respReq = {
      model: "gpt-target",
      input: [
        { role: "user", content: [respImg, { type: "input_text", text: "分析这张图" }] },
      ],
    };
    const { body: respOut } = await transformRequestBody({
      body: respReq,
      protocol: "responses",
      config,
      targetItem: { target: "openai/gpt", replyInChinese: "inherit" },
      engine,
    });
    assert.strictEqual(respOut.input[0].content[0], respImg);
    assert.equal(respOut.input[0].content[1].text, "Analyze this image");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("damaged placeholder triggers safe fallback to original text", async () => {
  const tmp = makeTempDir();
  try {
    const fakeFetch = async () =>
      new Response(
        JSON.stringify({
          choices: [{ message: { content: "Check this file without the placeholder" } }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    const engine = new TranslatorEngine({
      cache: new TranslationCache({ filePath: join(tmp, "cache.json") }),
      fetchImpl: fakeFetch,
      gatewayOpts: { gateway: "http://127.0.0.1:19999", configDir: tmp },
    });
    const config = {
      ...defaultConfig(),
      translator: { ...defaultConfig().translator, model: "deepseek/deepseek-chat" },
    };
    const original = "检查 `important.ts` 文件";
    const res = await engine.translateText(original, config);
    assert.equal(res.translated, false);
    assert.equal(res.text, original);
    assert.ok(res.warning);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("virtual provider exposes configured models and routing groups, translates, forwards, and blocks recursion", async () => {
  const tmp = makeTempDir();
  try {
    saveConfig(
      {
        translator: { mode: "gateway", model: "deepseek/deepseek-chat", timeoutMs: 10000 },
        prompt: DEFAULT_TRANSLATION_PROMPT,
        replyInChinese: false,
        targets: [
          { alias: "claude-opus-4-6", target: "anthropic/claude-opus-4-6", protocol: "auto" },
          { alias: "group-my-group", target: "group/my-group", protocol: "auto" },
        ],
      },
      tmp,
    );

    const seenUpstream = [];
    const fakeFetch = async (url, init = {}) => {
      const u = String(url);
      if (u.endsWith("/v1/models")) {
        return new Response(
          JSON.stringify({
            data: [
              { id: "deepseek/deepseek-chat", display_name: "DeepSeek Chat", owned_by: "deepseek", context_window: 128000, max_output_tokens: 8192 },
              { id: "anthropic/claude-opus-4-6", display_name: "Claude Opus 4.6", owned_by: "anthropic", context_window: 200000, max_output_tokens: 32000, modalities: { input: ["text", "image"], output: ["text"] }, reasoning: true, reasoning_levels: ["low", "high"] },
              { id: "group/my-group", display_name: "my-group", owned_by: "group", context_window: 200000, max_output_tokens: 64000 },
              { id: `${PROVIDER_ID}/claude-opus-4-6`, display_name: "Self Loop", owned_by: PROVIDER_ID },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      const body = JSON.parse(init.body);
      seenUpstream.push({ url: u, headers: init.headers, body });

      if (body.model === "deepseek/deepseek-chat") {
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: "Summarize the error shown in this image." } }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      if (u.endsWith("/v1/messages")) {
        return new Response(
          JSON.stringify({
            id: "msg_1",
            type: "message",
            role: "assistant",
            content: [{ type: "text", text: "Upstream Opus Reply" }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      if (u.endsWith("/v1/chat/completions")) {
        return new Response(
          JSON.stringify({
            id: "chatcmpl_1",
            choices: [{ message: { role: "assistant", content: "Group Reply" } }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      return new Response("not found", { status: 404 });
    };

    const runtime = createBridgeRuntime({
      configDir: tmp,
      gatewayOpts: { gateway: "http://127.0.0.1:19999" },
      fetchImpl: fakeFetch,
    });

    const hooks = runtime.buildPluginHooks();
    assert.equal(hooks.auth.single, true);
    assert.equal(hooks.auth.methods[0].keyless, true);
    assert.deepEqual(await hooks.auth.methods[0].authorize({}), { type: "success", key: "local" });

    const models = await hooks.provider.models();
    assert.ok(models["claude-opus-4-6"]);
    assert.equal(models["claude-opus-4-6"].api.npm, "@ai-sdk/anthropic");
    assert.equal(models["claude-opus-4-6"].capabilities.input.image, true);
    assert.equal(models["claude-opus-4-6"].capabilities.reasoning, true);
    assert.ok(models["group-my-group"]);
    assert.equal(models["group-my-group"].api.npm, "@ai-sdk/openai-compatible");

    const loaded = await hooks.auth.loader(async () => ({ type: "api", key: "local" }));

    // 1. Anthropic request with image + Chinese
    const anthropicRes = await loaded.fetch(`${VIRTUAL_BASE_URL}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "anthropic-version": "2023-06-01" },
      body: JSON.stringify({
        model: "claude-opus-4-6",
        max_tokens: 1024,
        messages: [
          {
            role: "user",
            content: [
              { type: "image", source: { type: "base64", media_type: "image/png", data: "XYZ123" } },
              { type: "text", text: "总结这张图里的报错" },
            ],
          },
        ],
      }),
    });
    assert.equal(anthropicRes.status, 200);
    const anthropicJson = await anthropicRes.json();
    assert.equal(anthropicJson.content[0].text, "Upstream Opus Reply");

    assert.equal(seenUpstream.length, 2);
    assert.equal(seenUpstream[0].body.model, "deepseek/deepseek-chat");
    assert.equal(seenUpstream[1].url, "http://127.0.0.1:19999/v1/messages");
    assert.equal(seenUpstream[1].body.model, "anthropic/claude-opus-4-6");
    assert.equal(seenUpstream[1].body.messages[0].content[0].source.data, "XYZ123");
    assert.equal(
      seenUpstream[1].body.messages[0].content[1].text,
      "Summarize the error shown in this image.",
    );

    // 2. Routing group request over OpenAI Chat
    const groupRes = await loaded.fetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "group-my-group",
        messages: [{ role: "user", content: "总结这张图里的报错" }],
      }),
    });
    assert.equal(groupRes.status, 200);
    // Cached translation reused; only 1 new upstream call (to group/my-group)
    assert.equal(seenUpstream.length, 3);
    assert.equal(seenUpstream[2].body.model, "group/my-group");
    assert.equal(
      seenUpstream[2].body.messages[0].content,
      "Summarize the error shown in this image.",
    );

    // 3. Recursion guard rejects internal header
    const loopRes = await loaded.fetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-translate-bridge-internal": "1",
      },
      body: JSON.stringify({ model: "group-my-group", messages: [] }),
    });
    assert.equal(loopRes.status, 400);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("settings HTTP handler lists models, saves config, and runs live test-translate", async () => {
  const tmp = makeTempDir();
  try {
    const fakeFetch = async (url) => {
      if (String(url).endsWith("/v1/models")) {
        return new Response(
          JSON.stringify({
            data: [
              { id: "deepseek/deepseek-chat", display_name: "DeepSeek Chat", owned_by: "deepseek" },
              { id: "group/my-group", display_name: "my-group", owned_by: "group" },
              { id: `${PROVIDER_ID}/ignored`, display_name: "Self", owned_by: PROVIDER_ID },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: "Check memory leaks in src/app.ts" } }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const runtime = createBridgeRuntime({
      configDir: tmp,
      gatewayOpts: { gateway: "http://127.0.0.1:19999" },
      fetchImpl: fakeFetch,
    });
    const handler = createSettingsHandler({
      runtime,
      syncFn: async () => ({ synced: true, note: "mocked" }),
      sessionToken: "test-tok-123",
    });

    const call = async (method, path, bodyObj, headers = {}) => {
      const req = {
        method,
        url: path,
        headers,
        on(ev, cb) {
          if (ev === "data" && bodyObj !== undefined) {
            cb(Buffer.from(JSON.stringify(bodyObj)));
          }
          if (ev === "end") cb();
        },
      };
      let status = 200;
      let resHeaders = {};
      let raw = "";
      const res = {
        writeHead(s, h = {}) {
          status = s;
          resHeaders = h;
        },
        end(data) { raw = String(data || ""); },
      };
      await handler(req, res);
      return { status, headers: resHeaders, raw, json: () => JSON.parse(raw) };
    };

    // Sandboxed iframe sends Origin: null and preflight OPTIONS
    const optRes = await call("OPTIONS", "/api/state", undefined, { origin: "null" });
    assert.equal(optRes.status, 204);
    assert.equal(optRes.headers["access-control-allow-origin"], "null");
    assert.ok(optRes.headers["access-control-allow-headers"].includes("x-mtb-token"));

    const stateRes = await call("GET", "/api/state", undefined, {
      origin: "null",
      "x-mtb-token": "test-tok-123",
    });
    assert.equal(stateRes.status, 200);
    assert.equal(stateRes.headers["access-control-allow-origin"], "null");
    const stateJson = stateRes.json();
    // Self model filtered out
    assert.equal(stateJson.models.length, 2);
    assert.equal(stateJson.config.replyInChinese, false);

    // Reject browser POST without valid token
    const badPost = await call("POST", "/api/config", {}, { origin: "null" });
    assert.equal(badPost.status, 403);

    const saveRes = await call(
      "POST",
      "/api/config",
      {
        translator: { mode: "gateway", model: "deepseek/deepseek-chat" },
        targets: [{ alias: "group-my-group", target: "group/my-group" }],
      },
      { origin: "null", "x-mtb-token": "test-tok-123" },
    );
    assert.equal(saveRes.status, 200);
    assert.equal(saveRes.json().synced, true);

    const testRes = await call(
      "POST",
      "/api/test-translate",
      { text: "帮我检查 src/app.ts 的内存泄漏" },
      { origin: "null", "x-mtb-token": "test-tok-123" },
    );
    assert.equal(testRes.status, 200);
    assert.equal(testRes.json().ok, true);
    assert.equal(testRes.json().translated, "Check memory leaks in src/app.ts");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("resolveMagpieBinary finds macOS app bundle and homebrew binaries when PATH is minimal", () => {
  const fromApp = resolveMagpieBinary({
    platform: "darwin",
    env: { PATH: "/usr/bin:/bin" },
    home: "/Users/tester",
    parentExe: "",
    existsFn: (p) => p === "/Applications/magpie.app/Contents/MacOS/magpie",
  });
  assert.equal(fromApp, "/Applications/magpie.app/Contents/MacOS/magpie");

  const fromParent = resolveMagpieBinary({
    platform: "darwin",
    env: { PATH: "/usr/bin:/bin" },
    home: "/Users/tester",
    parentExe: "/Users/tester/Custom/magpie.app/Contents/MacOS/magpie",
    existsFn: (p) => p === "/Users/tester/Custom/magpie.app/Contents/MacOS/magpie",
  });
  assert.equal(fromParent, "/Users/tester/Custom/magpie.app/Contents/MacOS/magpie");

  const fromBrew = resolveMagpieBinary({
    platform: "darwin",
    env: { PATH: "/usr/bin:/bin" },
    home: "/Users/tester",
    parentExe: "",
    existsFn: (p) => p === "/opt/homebrew/bin/magpie",
  });
  assert.equal(fromBrew, "/opt/homebrew/bin/magpie");
});

test("settings handler persists session token across host restarts so open pages never 403", async () => {
  const tmp = makeTempDir();
  try {
    const fakeFetch = async () =>
      new Response(JSON.stringify({ data: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });

    const invoke = async (handler, method, path, headers = {}) => {
      const req = {
        method,
        url: path,
        headers,
        on(ev, cb) {
          if (ev === "end") cb();
        },
      };
      let status = 200;
      let raw = "";
      const res = {
        writeHead(s) { status = s; },
        end(data) { raw = String(data || ""); },
      };
      await handler(req, res);
      return { status, raw };
    };

    const rt1 = createBridgeRuntime({ configDir: tmp, gatewayOpts: { gateway: "http://127.0.0.1:19999" }, fetchImpl: fakeFetch });
    const h1 = createSettingsHandler({ runtime: rt1, syncFn: async () => ({ synced: true, note: "ok" }) });
    const page1 = await invoke(h1, "GET", "/");
    const token1 = page1.raw.match(/sessionToken = "([^"]+)"/)?.[1];
    assert.ok(token1 && token1.length >= 24);

    // Simulate plugin host restart with a brand new handler instance reading the same configDir
    const rt2 = createBridgeRuntime({ configDir: tmp, gatewayOpts: { gateway: "http://127.0.0.1:19999" }, fetchImpl: fakeFetch });
    const h2 = createSettingsHandler({ runtime: rt2, syncFn: async () => ({ synced: true, note: "ok" }) });
    const st = await invoke(h2, "GET", "/api/state", { origin: "null", "x-mtb-token": token1 });
    assert.equal(st.status, 200);
    const sync = await invoke(h2, "POST", "/api/sync", { origin: "null", "x-mtb-token": token1 });
    assert.equal(sync.status, 200);

    // Stale token on GET /api/state still succeeds for allowed origin and returns latest sessionToken
    const staleGet = await invoke(h2, "GET", "/api/state", { origin: "null", "x-mtb-token": "stale-old-token" });
    assert.equal(staleGet.status, 200);
    assert.equal(JSON.parse(staleGet.raw).sessionToken, token1);

    // Untrusted external website origin is always blocked
    const evilGet = await invoke(h2, "GET", "/api/state", { origin: "https://evil.example" });
    assert.equal(evilGet.status, 403);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
