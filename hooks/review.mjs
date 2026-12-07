import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const schema = join(root, "hooks/verdict.schema.json");
const policy = readFileSync(join(root, "hooks/review-policy.md"), "utf8");
const request = await new Promise((resolve) => {
  let input = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => { input += chunk; });
  process.stdin.on("end", () => resolve(input));
});
const directory = mkdtempSync(join(tmpdir(), "workflow-review-"));
let failure = "応答を解釈できませんでした";
try {
  const harness = process.argv[2];
  const { history_file: history, snapshot: current } = JSON.parse(request);
  let extraArgs = [];
  if (process.env.EC_HOOK_REVIEW_ARGS !== undefined) {
    try {
      extraArgs = JSON.parse(process.env.EC_HOOK_REVIEW_ARGS);
    } catch {
      extraArgs = null;
    }
    if (!Array.isArray(extraArgs) || !extraArgs.every((arg) => typeof arg === "string")) {
      failure = "EC_HOOK_REVIEW_ARGS を文字列の JSON 配列で指定してください";
      throw new Error("Invalid EC_HOOK_REVIEW_ARGS");
    }
  }
  const output = join(directory, "verdict.json");
  const prompt = `${policy}\n\nskill の正本: ${join(root, "skills")}\n検証 runner の正本: ${join(root, "hooks/run.mjs")}\n\n検査対象 JSON:\n${request}`;
  const args = harness === "codex" ? [
    "-a", "never", "exec", "--disable", "hooks", "--sandbox", "read-only",
    "--skip-git-repo-check", "--ephemeral", "--config", "mcp_servers={}",
    "--disable", "apps", "--config", "plugins={}",
    "--config", "agents.enabled=false", "--config", 'web_search="disabled"',
    ...extraArgs,
    "--output-schema", schema, "--output-last-message", output, "-",
  ] : [
    "-p", "--restricted", "--setting-sources", "", "--settings", '{"disableAllHooks":true}',
    "--strict-mcp-config", "--tools", "Read,Grep,Glob", "--permission-mode", "dontAsk",
    "--add-dir", join(root, "skills"),
    ...(current?.root ? ["--add-dir", current.root] : []),
    ...(history ? ["--add-dir", dirname(history)] : []),
    "--no-session-persistence", "--output-format", "json", "--json-schema", readFileSync(schema, "utf8"),
    ...extraArgs,
  ];
  if (!["codex", "claude"].includes(harness)) throw new Error("Unknown harness");
  const env = { ...process.env };
  delete env.CLAUDECODE;
  const result = spawnSync(harness, args, {
    input: prompt, encoding: "utf8", env, timeout: 120000, maxBuffer: 1024 * 1024,
  });
  if (result.error || result.status !== 0) {
    failure = result.error?.code === "ETIMEDOUT" ? "120秒以内に終了しませんでした"
      : `CLI が終了しました (code=${result.status ?? result.error?.code})`;
    throw new Error("Reviewer did not complete");
  }
  const verdict = harness === "codex"
    ? JSON.parse(readFileSync(output, "utf8"))
    : JSON.parse(result.stdout).structured_output;
  if (!verdict || typeof verdict.allow !== "boolean") throw new Error("Invalid reviewer verdict");
  process.stdout.write(`${JSON.stringify(verdict)}\n`);
} catch {
  process.stderr.write(`読み取り専用の検査担当: ${failure}。\n`);
  process.exitCode = 1;
} finally {
  rmSync(directory, { recursive: true, force: true });
}
