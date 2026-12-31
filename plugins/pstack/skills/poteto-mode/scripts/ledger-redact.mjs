const replacement = "[REDACTED]";
const suffix = "… [truncated]";
const separator = /(?:\\?["'])?[ \t]*[=:][ \t]*/;
const escapedJsonString =
  /\\"(?:\\\\(?:\\.|[^\\\r\n])|\\[^"\\]|[^\\\r\n])*(?:\\")?/;
const value = /"(?:\\.|[^"\\\r\n])*"?|'(?:\\.|[^'\\\r\n])*'?|[^\s&,;'"{}]+/;
const secrets = [
  /key|[\w.-]*[_-]key|[\w.-]*(?:password|passwd|token|secret|api[_-]?key|private[_-]?key|access[_-]?key|credential|authorization)[\w-]*/i,
  /[\w.-]+Key/,
].map(({ source, flags }) => ({
  secretKey: new RegExp(`^(${source})$`, flags),
  assignment: new RegExp(
    String.raw`(?<!://)\b(${source})(${separator.source})(${escapedJsonString.source}|${value.source})`,
    flags + "g"
  ),
}));

function redact(text) {
  text = text
    .replace(
      /-----BEGIN (?:[\w-]+ )*PRIVATE KEY-----[\s\S]*?(?:-----END (?:[\w-]+ )*PRIVATE KEY-----|$)/g,
      replacement
    )
    .replace(
      /(\b(?:Bearer|Authorization[ \t]*[:=][ \t]*(?:Basic|Token|Digest|ApiKey))[ \t]+)[^\s,;'"<>]+/gi,
      "$1" + replacement
    )
    .replace(
      /(\b[a-z][\w+.-]*:\/\/[^/\s:@?#"',{}]*:)[^/\s?#"',{}]+@/gi,
      "$1" + replacement + "@"
    )
    .replace(
      /\b(?:gh[pousr]_|github_pat_|sk-|xox[bp]-)[a-zA-Z0-9_.-]+|AKIA[0-9A-Z]{16}/g,
      replacement
    );
  for (const { assignment } of secrets) {
    text = text.replace(assignment, (whole, key, separator, value) => {
      if (
        key.toLowerCase() === "authorization" &&
        /^(?:Bearer|Basic|Token|Digest|ApiKey)$/i.test(value)
      )
        return whole;
      const quote = value.match(/^\\?["']/)?.[0] ?? "";
      return key + separator + quote + replacement + quote;
    });
  }
  return text;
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
    if (
      !key.endsWith("_tokens") &&
      secrets.some(({ secretKey }) => secretKey.test(key))
    )
      return replacement;
    return typeof item === "string" ? scrubText(item) : item;
  });
}
