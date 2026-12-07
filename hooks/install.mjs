import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const [harness, destination] = process.argv.slice(2);
if (!["codex", "claude"].includes(harness) || !destination) {
  process.stderr.write("使い方: node hooks/install.mjs codex|claude 設定JSONのパス\n");
  process.exit(1);
}
const path = resolve(destination);
const existing = lstatSync(path, { throwIfNoEntry: false });
if (existing?.isSymbolicLink()) {
  process.stderr.write("設定はリンクで管理されています。別の JSON へ生成し、設定の正本に反映してください。\n");
  process.exit(1);
}
if (existing?.isDirectory()) {
  process.stderr.write(`${path}: 設定ファイルではなくディレクトリが指定されています。\n`);
  process.exit(1);
}
let settings = {};
if (existsSync(path)) {
  try {
    settings = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    settings = null;
  }
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) {
    process.stderr.write(`${path}: 設定 JSON を読み取れません。内容を確認してください。\n`);
    process.exit(1);
  }
}
const script = fileURLToPath(new URL("gate.mjs", import.meta.url));
const quoted = `'${script.replaceAll("'", "'\"'\"'")}'`;
const command = `node ${quoted} ${harness}`;
const events = ["SessionStart", "UserPromptSubmit", "SubagentStart", "PreToolUse", "PostToolUse", "Stop", "SubagentStop"];
if (harness === "claude") events.push("PostToolUseFailure", "PreSkillShellCommand");
settings.hooks ??= {};
for (const event of events) {
  const groups = settings.hooks[event] ??= [];
  if (groups.some((group) => group.hooks?.some((hook) => hook.command === command))) continue;
  const hook = { type: "command", command, timeout: 180 };
  if (harness === "codex" && !["Stop", "SubagentStop"].includes(event)) hook.additionalContextLimit = 12000;
  if (harness === "claude" && ["PreToolUse", "PreSkillShellCommand", "UserPromptSubmit"].includes(event)) {
    hook.onFailure = "block";
  }
  groups.push({ hooks: [hook] });
}
const temporary = `${path}.${process.pid}`;
try {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(temporary, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 });
  renameSync(temporary, path);
} catch {
  rmSync(temporary, { force: true });
  process.stderr.write(`${path}: 設定を書き込めませんでした。\n`);
  process.exit(1);
}
process.stdout.write("工程検査 hooks を追加しました。\n");
