import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { redact } from "./redact.mjs";

const args = process.argv.slice(2);
if (args[0] === "--") args.shift();
const timeout = Number(process.env.EC_HOOK_RUN_TIMEOUT_MS ?? 120000);
if (!args.length || !Number.isSafeInteger(timeout) || timeout <= 0) {
  process.stderr.write("使い方: node hooks/run.mjs -- 実行ファイル 引数...\n");
  process.exit(2);
}
const result = spawnSync(args[0], args.slice(1), {
  encoding: "utf8", stdio: ["inherit", "pipe", "pipe"], timeout,
  killSignal: "SIGKILL", maxBuffer: 8 * 1024 * 1024,
});
const record = {
  command: args, exit_code: result.status, signal: result.signal,
  error: result.error?.code ?? null, timeout_ms: timeout,
  stdout: result.stdout ?? "", stderr: result.stderr ?? "",
};
const safe = JSON.parse(JSON.stringify(record, (_key, value) => typeof value === "string" ? redact(value) : value));
try {
  const directory = process.env.EC_HOOK_STATE_DIR ?? join(tmpdir(), `everything-codex-hooks-${process.getuid()}`);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, `run-${randomUUID()}.json`);
  writeFileSync(path, JSON.stringify(safe, null, 2), { mode: 0o600 });
  const excerpt = (text) => text.length <= 1000 ? text : `${text.slice(0, 500)}\n[TRUNCATED]\n${text.slice(-500)}`;
  process.stdout.write(`${JSON.stringify({
    record_path: path, exit_code: safe.exit_code, signal: safe.signal, error: safe.error,
    timeout_ms: safe.timeout_ms, stdout: excerpt(safe.stdout), stderr: excerpt(safe.stderr),
    output_truncated: safe.stdout.length > 1000 || safe.stderr.length > 1000,
  })}\n`);
  process.exitCode = !result.error && Number.isInteger(result.status) ? result.status : 1;
} catch {
  process.stderr.write("検証結果を保存できませんでした。\n");
  process.exitCode = 1;
}
