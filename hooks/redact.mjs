export function redact(text) {
  const ranges = [];
  for (const match of text.matchAll(/(Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi)) {
    ranges.push([match.index + match[1].length, match.index + match[0].length]);
  }
  for (const [name, secret] of Object.entries(process.env)) {
    if (/token|secret|password|api.?key/i.test(name) && secret.length >= 8) {
      for (let index = text.indexOf(secret); index !== -1; index = text.indexOf(secret, index + 1)) {
        ranges.push([index, index + secret.length]);
      }
    }
  }
  ranges.sort(([leftStart, leftEnd], [rightStart, rightEnd]) => leftStart - rightStart || rightEnd - leftEnd);
  const merged = [];
  for (const [start, end] of ranges) {
    const previous = merged.at(-1);
    if (previous && start <= previous[1]) previous[1] = Math.max(previous[1], end);
    else merged.push([start, end]);
  }
  let output = "";
  let cursor = 0;
  for (const [start, end] of merged) {
    output += text.slice(cursor, start) + "[REDACTED]";
    cursor = end;
  }
  return output + text.slice(cursor);
}

export function redactValue(value, { keys = false } = {}) {
  if (typeof value === "string") return redact(value);
  if (Array.isArray(value)) return value.map((item) => redactValue(item, { keys }));
  if (value && typeof value === "object") {
    const result = Object.create(null);
    for (const [key, item] of Object.entries(value)) {
      const label = keys ? redact(key) : key;
      let name = label;
      for (let index = 2; Object.hasOwn(result, name); index += 1) name = `${label} [${index}]`;
      result[name] = redactValue(item, { keys });
    }
    return result;
  }
  return value;
}
