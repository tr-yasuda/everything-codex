import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const decode = (value, decoder) => {
  try {
    return decoder(value);
  } catch {
    return value;
  }
};

function markdownFiles() {
  return spawnSync("git", ["ls-files", "*.md"], { cwd: root, encoding: "utf8" })
    .stdout.trim().split("\n").filter(Boolean);
}

function headingSlugs(text) {
  const slugs = new Set();
  const counts = new Map();
  let fenced = false;
  for (const line of text.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) {
      fenced = !fenced;
      continue;
    }
    if (fenced) continue;
    const heading = line.match(/^#{1,6}\s+(.*?)\s*#*\s*$/)?.[1];
    if (!heading) continue;
    const base = heading.toLowerCase()
      .replace(/`([^`]*)`/g, "$1")
      .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/<[^>]+>/g, "")
      .replace(/[^\p{L}\p{N}\s_-]/gu, "")
      .trim().replace(/\s+/g, "-");
    const count = counts.get(base) ?? 0;
    counts.set(base, count + 1);
    slugs.add(count ? `${base}-${count}` : base);
  }
  return slugs;
}

test("文書内の相対リンクとアンカーが存在する", () => {
  const slugs = new Map();
  const slugsFor = (path) => {
    if (!slugs.has(path)) slugs.set(path, headingSlugs(readFileSync(path, "utf8")));
    return slugs.get(path);
  };
  const problems = [];
  for (const file of markdownFiles()) {
    const document = join(root, file);
    const text = readFileSync(document, "utf8").replace(/```[\s\S]*?```/g, "");
    const targets = [
      ...[...text.matchAll(/\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)].map((match) => match[1]),
      ...[...text.matchAll(/^\[[^\]]+\]:\s*(\S+)/gm)].map((match) => match[1]),
    ];
    for (const target of targets) {
      if (/^[a-z][a-z0-9+.-]*:/i.test(target)) continue;
      const [pathWithQuery, anchor] = target.split("#");
      const path = pathWithQuery.split("?")[0];
      if (!path && !anchor) continue;
      const resolved = path ? resolve(dirname(document), decode(path, decodeURI)) : document;
      if (!existsSync(resolved)) {
        problems.push(`${file}: ${target}`);
        continue;
      }
      if (anchor && resolved.endsWith(".md")
        && !slugsFor(resolved).has(decode(anchor, decodeURIComponent).toLowerCase())) {
        problems.push(`${file}: ${target}`);
      }
    }
  }
  assert.deepEqual(problems, []);
});
