import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const [harness, destination] = process.argv.slice(2);
if (!["codex", "claude"].includes(harness) || !destination) {
  process.stderr.write("使い方: node hooks/install.mjs codex|claude 設定JSONのパス\n");
  process.exit(1);
}
const path = resolve(destination);
if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) {
  process.stderr.write("設定はリンクで管理されています。別の JSON へ生成し、設定の正本に反映してください。\n");
  process.exit(1);
}
const settings = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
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
mkdirSync(dirname(path), { recursive: true });
const temporary = `${path}.${process.pid}`;
writeFileSync(temporary, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 });
renameSync(temporary, path);
process.stdout.write("工程検査 hooks を追加しました。\n");
