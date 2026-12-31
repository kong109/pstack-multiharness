const replacement = "[REDACTED]";
const suffix = "… [truncated]";
const secretName =
  /key|[\w.-]*(?:password|passwd|token|secret|api[_-]?key|private[_-]?key|access[_-]?key|credential|authorization)[\w-]*/i;
const secretKey = new RegExp("^(" + secretName.source + ")$", "i");
const value =
  /(["']?[ \t]*[=:][ \t]*)("(?:\\.|[^"\\\r\n])*"?|'(?:\\.|[^'\\\r\n])*'?|[^\s&,;'"{}]+)/;
const assignment = new RegExp(
  "\\b(" + secretName.source + ")" + value.source,
  "gi"
);

function redact(text) {
  return text
    .replace(
      /-----BEGIN (?:[\w-]+ )*PRIVATE KEY-----[\s\S]*?(?:-----END (?:[\w-]+ )*PRIVATE KEY-----|$)/g,
      replacement
    )
    .replace(/(\bBearer[ \t]+)[^\s,;'"<>]+/gi, "$1" + replacement)
    .replace(
      /\b(?:gh[pousr]_|github_pat_|sk-|xox[bp]-)[a-zA-Z0-9_.-]+|AKIA[0-9A-Z]{16}/g,
      replacement
    )
    .replace(assignment, (whole, key, separator, value) => {
      if (
        key.toLowerCase() === "authorization" &&
        value.toLowerCase() === "bearer"
      )
        return whole;
      const quote = /^["']/.test(value) ? value[0] : "";
      return key + separator + quote + replacement + quote;
    });
}

function prefix(bytes, length) {
  let end = Math.min(length, bytes.length);
  while (end && (bytes[end] & 0xc0) === 0x80) end--;
  return bytes.toString("utf8", 0, end);
}

export function scrubText(text, { maxBytes = 4096 } = {}) {
  if (text == null) return text;
  const clean = redact(String(text));
  if (Buffer.byteLength(clean) <= maxBytes) return clean;
  const budget = maxBytes - Buffer.byteLength(suffix);
  if (budget < 0) return prefix(Buffer.from(suffix), Math.max(0, maxBytes));
  return prefix(Buffer.from(clean), budget) + suffix;
}

export function scrubRecord(obj, fields = Object.keys(obj)) {
  const result = { ...obj };
  for (const field of fields) {
    if (typeof result[field] === "string")
      result[field] = scrubText(result[field]);
  }
  return result;
}

export function scrubJson(value) {
  const data = typeof value === "string" ? JSON.parse(value) : value;
  return JSON.stringify(data, (key, item) => {
    if (secretKey.test(key) && !key.endsWith("_tokens")) return replacement;
    return typeof item === "string" ? scrubText(item) : item;
  });
}
