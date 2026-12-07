import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { redactValue } from "./redact.mjs";

const DEFAULT_TIMEOUT_MS = 120000;
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const EXCERPT_LIMIT = 1000;
const TRUNCATED_MARKER = "\n[TRUNCATED]\n";

const args = process.argv.slice(2);
if (args[0] === "--") args.shift();
const timeout = Number(process.env.EC_HOOK_RUN_TIMEOUT_MS ?? DEFAULT_TIMEOUT_MS);
if (!args.length || !Number.isSafeInteger(timeout) || timeout <= 0) {
  process.stderr.write("使い方: node hooks/run.mjs -- 実行ファイル 引数...\n");
  process.exit(2);
}
const result = spawnSync(args[0], args.slice(1), {
  encoding: "utf8", stdio: ["inherit", "pipe", "pipe"], timeout,
  killSignal: "SIGKILL", maxBuffer: MAX_OUTPUT_BYTES,
});
const record = {
  command: args, exit_code: result.status, signal: result.signal,
  error: result.error?.code ?? null, timeout_ms: timeout,
  stdout: result.stdout ?? "", stderr: result.stderr ?? "",
};
const safe = redactValue(record);
try {
  const directory = process.env.EC_HOOK_STATE_DIR ?? join(tmpdir(), `everything-codex-hooks-${process.getuid()}`);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o700) {
    const error = new Error("Unsafe state directory");
    error.code = "UNSAFE_STATE_DIR";
    throw error;
  }
  const path = join(directory, `run-${randomUUID()}.json`);
  writeFileSync(path, JSON.stringify(safe, null, 2), { mode: 0o600 });
    const excerpt = (text) => {
      if (text.length <= EXCERPT_LIMIT) return text;
      const edge = Math.floor((EXCERPT_LIMIT - TRUNCATED_MARKER.length) / 2);
      return `${text.slice(0, edge)}${TRUNCATED_MARKER}${text.slice(-edge)}`;
    };
  process.stdout.write(`${JSON.stringify({
    record_path: path, exit_code: safe.exit_code, signal: safe.signal, error: safe.error,
    timeout_ms: safe.timeout_ms, stdout: excerpt(safe.stdout), stderr: excerpt(safe.stderr),
      output_truncated: safe.stdout.length > EXCERPT_LIMIT || safe.stderr.length > EXCERPT_LIMIT,
  })}\n`);
  process.exitCode = !result.error && Number.isInteger(result.status) ? result.status : 1;
} catch (error) {
  process.stderr.write(error.code === "UNSAFE_STATE_DIR"
    ? "記録の保存先が本人所有の 0700 のディレクトリではありません。\n"
    : "検証結果を保存できませんでした。\n");
  process.exitCode = 1;
}
