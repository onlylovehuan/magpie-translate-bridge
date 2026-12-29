// Detect Chinese text and protect non-prose segments (fenced code blocks,
// inline code, agent system tags) with stable placeholders before translation.

const CJK_RE = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/;

const SYSTEM_TAG_NAMES = [
  "system-reminder",
  "system_instruction",
  "environment_context",
  "user_information",
  "ADDITIONAL_METADATA",
  "USER_SETTINGS_CHANGE",
  "task-notification",
  "command-message",
  "command-name",
  "local-command-stdout",
  "local-command-caveat",
];

const SYSTEM_TAG_RE = new RegExp(
  `<(${SYSTEM_TAG_NAMES.join("|")})(?:\\s[^>]*)?>[\\s\\S]*?<\\/\\1>`,
  "gi",
);

const FENCED_CODE_RE = /(^|\n)([ \t]*)(```+|~~~+)[^\n]*\n[\s\S]*?\n\2\3[ \t]*(?=\n|$)/g;
const INLINE_CODE_RE = /(`+)([^`\n]+?)\1/g;

export function hasChinese(text) {
  return typeof text === "string" && CJK_RE.test(text);
}

/**
 * Replace system tags, fenced code blocks, and inline code spans with
 * deterministic placeholders so the translation model preserves them verbatim.
 */
export function protectText(input) {
  const text = String(input ?? "");
  const tokens = [];
  const stash = (segment) => {
    const placeholder = `__MTB_PROTECT_${tokens.length}__`;
    tokens.push({ placeholder, segment });
    return placeholder;
  };

  let out = text;

  // 1. Protect agent/system injected XML blocks first (entire block verbatim).
  out = out.replace(SYSTEM_TAG_RE, (match) => stash(match));

  // 2. Protect fenced code blocks (preserving leading newline outside token).
  out = out.replace(FENCED_CODE_RE, (match, lead) => {
    const body = lead ? match.slice(lead.length) : match;
    return `${lead || ""}${stash(body)}`;
  });

  // 3. Protect inline code spans.
  out = out.replace(INLINE_CODE_RE, (match) => stash(match));

  return {
    protectedText: out,
    tokens,
    needsTranslation: hasChinese(out),
  };
}

export function restoreText(translated, tokens) {
  let out = String(translated ?? "");
  if (!Array.isArray(tokens) || !tokens.length) return out;
  // Restore in reverse order in case nested patterns ever occur.
  for (let i = tokens.length - 1; i >= 0; i--) {
    const { placeholder, segment } = tokens[i];
    out = out.split(placeholder).join(segment);
  }
  return out;
}

export function wrapSourceText(text) {
  return `<source_text>\n${text}\n</source_text>`;
}

export function unwrapTranslatedText(raw) {
  let out = String(raw ?? "").trim();
  // Strip accidental <source_text> or <translation> wrapper tags if a model echoes them.
  out = out
    .replace(/^<(?:source_text|translation|translated_text|output)>\s*/i, "")
    .replace(/\s*<\/(?:source_text|translation|translated_text|output)>$/i, "")
    .trim();
  return out;
}
