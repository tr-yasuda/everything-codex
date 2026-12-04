export function redact(text) {
  for (const [name, secret] of Object.entries(process.env)) {
    if (/token|secret|password|api.?key/i.test(name) && secret.length >= 8) {
      text = text.replaceAll(secret, "[REDACTED]");
    }
  }
  return text.replace(/(Bearer\s+)[\w.\-]+/gi, "$1[REDACTED]");
}
