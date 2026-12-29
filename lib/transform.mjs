import { CHINESE_REPLY_INSTRUCTION } from "./config.mjs";

export function shouldReplyInChinese(config, targetItem) {
  const mode = targetItem?.replyInChinese || "inherit";
  if (mode === "on") return true;
  if (mode === "off") return false;
  return Boolean(config?.replyInChinese);
}

function appendAnthropicChineseHint(body) {
  const hint = CHINESE_REPLY_INSTRUCTION;
  if (typeof body.system === "string") {
    if (body.system.includes(hint)) return body.system;
    return body.system ? `${body.system}\n\n${hint}` : hint;
  }
  if (Array.isArray(body.system)) {
    const already = body.system.some(
      (b) => b && typeof b.text === "string" && b.text.includes(hint),
    );
    if (already) return body.system;
    return [...body.system, { type: "text", text: hint }];
  }
  return hint;
}

function appendChatChineseHint(messages) {
  const hint = CHINESE_REPLY_INSTRUCTION;
  const list = Array.isArray(messages) ? [...messages] : [];
  const sysIdx = list.findIndex(
    (m) => m && (m.role === "system" || m.role === "developer"),
  );
  if (sysIdx >= 0) {
    const sys = list[sysIdx];
    if (typeof sys.content === "string") {
      if (!sys.content.includes(hint)) {
        list[sysIdx] = {
          ...sys,
          content: sys.content ? `${sys.content}\n\n${hint}` : hint,
        };
      }
      return list;
    }
    if (Array.isArray(sys.content)) {
      const already = sys.content.some(
        (p) => p && typeof p.text === "string" && p.text.includes(hint),
      );
      if (!already) {
        list[sysIdx] = {
          ...sys,
          content: [...sys.content, { type: "text", text: hint }],
        };
      }
      return list;
    }
  }
  return [{ role: "system", content: hint }, ...list];
}

function appendResponsesChineseHint(body) {
  const hint = CHINESE_REPLY_INSTRUCTION;
  if (typeof body.instructions === "string") {
    if (body.instructions.includes(hint)) return body.instructions;
    return body.instructions ? `${body.instructions}\n\n${hint}` : hint;
  }
  return hint;
}

function findLastUserIndex(items) {
  for (let i = items.length - 1; i >= 0; i--) {
    if (items[i] && items[i].role === "user") return i;
  }
  return -1;
}

/**
 * Translate Chinese user text segments inside a client request body while
 * preserving all images, files, tool blocks, and non-user messages untouched.
 *
 * Uses structural sharing instead of deep JSON cloning so large base64 images
 * are neither copied redundantly nor sent to the translation model.
 */
export async function transformRequestBody({
  body,
  protocol,
  config,
  targetItem,
  engine,
  signal,
}) {
  const stats = {
    translatedSegments: 0,
    cachedSegments: 0,
    preservedImages: 0,
    totalMs: 0,
  };

  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { body, stats };
  }

  const translateHistory = config?.translateHistory !== false;
  const targetLabel = targetItem?.target || "";
  const tasks = [];

  const queueTranslate = (text, apply) => {
    tasks.push(
      engine
        .translateText(text, config, { signal, targetLabel })
        .then((res) => {
          stats.totalMs += res.ms || 0;
          if (res.translated) {
            if (res.cached) stats.cachedSegments += 1;
            else stats.translatedSegments += 1;
            apply(res.text);
          }
        }),
    );
  };

  const out = { ...body };
  const replyZh = shouldReplyInChinese(config, targetItem);

  if (protocol === "anthropic") {
    if (Array.isArray(body.messages)) {
      const lastUser = findLastUserIndex(body.messages);
      const nextMessages = body.messages.map((msg, idx) => {
        if (!msg || msg.role !== "user") return msg;
        if (!translateHistory && idx !== lastUser) return msg;

        if (typeof msg.content === "string") {
          const clone = { ...msg };
          queueTranslate(msg.content, (translated) => {
            clone.content = translated;
          });
          return clone;
        }

        if (Array.isArray(msg.content)) {
          let touched = false;
          const nextContent = msg.content.map((block) => {
            if (!block || typeof block !== "object") return block;
            if (block.type === "image" || block.type === "document") {
              stats.preservedImages += 1;
              return block; // preserved by reference verbatim
            }
            if (block.type === "text" && typeof block.text === "string") {
              touched = true;
              const bClone = { ...block };
              queueTranslate(block.text, (translated) => {
                bClone.text = translated;
              });
              return bClone;
            }
            // tool_result, tool_use, thinking, etc. preserved untouched
            return block;
          });
          return touched ? { ...msg, content: nextContent } : msg;
        }

        return msg;
      });
      out.messages = nextMessages;
    }
    if (replyZh) {
      out.system = appendAnthropicChineseHint(out);
    }
  } else if (protocol === "chat") {
    if (Array.isArray(body.messages)) {
      const lastUser = findLastUserIndex(body.messages);
      const nextMessages = body.messages.map((msg, idx) => {
        if (!msg || msg.role !== "user") return msg;
        if (!translateHistory && idx !== lastUser) return msg;

        if (typeof msg.content === "string") {
          const clone = { ...msg };
          queueTranslate(msg.content, (translated) => {
            clone.content = translated;
          });
          return clone;
        }

        if (Array.isArray(msg.content)) {
          let touched = false;
          const nextContent = msg.content.map((part) => {
            if (!part || typeof part !== "object") return part;
            if (
              part.type === "image_url" ||
              part.type === "image" ||
              part.type === "input_image" ||
              part.type === "input_audio" ||
              part.type === "file"
            ) {
              stats.preservedImages += 1;
              return part; // preserved verbatim
            }
            if (part.type === "text" && typeof part.text === "string") {
              touched = true;
              const pClone = { ...part };
              queueTranslate(part.text, (translated) => {
                pClone.text = translated;
              });
              return pClone;
            }
            return part;
          });
          return touched ? { ...msg, content: nextContent } : msg;
        }

        return msg;
      });
      out.messages = nextMessages;
    }
    if (replyZh) {
      out.messages = appendChatChineseHint(out.messages);
    }
  } else if (protocol === "responses") {
    if (typeof body.input === "string") {
      queueTranslate(body.input, (translated) => {
        out.input = translated;
      });
    } else if (Array.isArray(body.input)) {
      const lastUser = findLastUserIndex(body.input);
      const nextInput = body.input.map((item, idx) => {
        if (!item || item.role !== "user") return item;
        if (!translateHistory && idx !== lastUser) return item;

        if (typeof item.content === "string") {
          const clone = { ...item };
          queueTranslate(item.content, (translated) => {
            clone.content = translated;
          });
          return clone;
        }

        if (Array.isArray(item.content)) {
          let touched = false;
          const nextContent = item.content.map((part) => {
            if (!part || typeof part !== "object") return part;
            if (
              part.type === "input_image" ||
              part.type === "image_url" ||
              part.type === "input_file"
            ) {
              stats.preservedImages += 1;
              return part;
            }
            if (
              (part.type === "input_text" || part.type === "text") &&
              typeof part.text === "string"
            ) {
              touched = true;
              const pClone = { ...part };
              queueTranslate(part.text, (translated) => {
                pClone.text = translated;
              });
              return pClone;
            }
            return part;
          });
          return touched ? { ...item, content: nextContent } : item;
        }

        return item;
      });
      out.input = nextInput;
    }
    if (replyZh) {
      out.instructions = appendResponsesChineseHint(out);
    }
  }

  if (tasks.length > 0) {
    await Promise.all(tasks);
  }

  return { body: out, stats };
}
