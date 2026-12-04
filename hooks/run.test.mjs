import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const runner = fileURLToPath(new URL("run.mjs", import.meta.url));

test("検証コマンドの実際の終了コードと両出力を記録する", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "workflow-run-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const result = spawnSync(process.execPath, [runner, "--", process.execPath, "-e",
    'process.stdout.write("actual output\\n"); process.stderr.write("assertion failed\\n"); process.exit(3);',
  ], { encoding: "utf8", env: { ...process.env, EC_HOOK_STATE_DIR: directory } });
  assert.equal(result.status, 3);
  const record = JSON.parse(result.stdout);
  assert.equal(record.exit_code, 3);
  assert.equal(record.stdout, "actual output\n");
  assert.equal(record.stderr, "assertion failed\n");
  assert.equal(record.error, null);
});

test("出力の抜粋から省いた内容は元の記録で確認できる", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "workflow-output-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const result = spawnSync(process.execPath, [runner, "--", process.execPath, "-e", 'process.stdout.write("あ".repeat(2000));'], {
    encoding: "utf8", env: { ...process.env, EC_HOOK_STATE_DIR: directory },
  });
  assert.equal(result.status, 0);
  const report = JSON.parse(result.stdout);
  assert.equal(report.exit_code, 0);
  assert.equal(report.output_truncated, true);
  assert.ok(report.stdout.length < 2000);
  assert.equal(JSON.parse(readFileSync(report.record_path, "utf8")).stdout, "あ".repeat(2000));
});

test("実行時間を超えたコマンドを成功や RED として記録しない", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "workflow-timeout-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const result = spawnSync(process.execPath, [runner, "--", process.execPath, "-e",
    'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);',
  ], { encoding: "utf8", timeout: 5000, env: { ...process.env, EC_HOOK_STATE_DIR: directory, EC_HOOK_RUN_TIMEOUT_MS: "200" } });
  assert.equal(result.status, 1);
  const report = JSON.parse(result.stdout);
  assert.equal(report.exit_code, null);
  assert.equal(report.error, "ETIMEDOUT");
  assert.equal(report.signal, "SIGKILL");
});

test("実行結果の表示と保存でも既知の認証値を置き換える", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "workflow-run-secret-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const result = spawnSync(process.execPath, [runner, "--", process.execPath, "-e", "process.stdout.write(process.env.EC_TEST_API_KEY);"], {
    encoding: "utf8", env: { ...process.env, EC_HOOK_STATE_DIR: directory, EC_TEST_API_KEY: 'fixture"\\\nprivate-value' },
  });
  assert.equal(result.status, 0);
  const report = JSON.parse(result.stdout);
  assert.equal(report.stdout, "[REDACTED]");
  assert.equal(JSON.parse(readFileSync(report.record_path, "utf8")).stdout, "[REDACTED]");
});

test("子が0で終了しても出力回収のエラーがあれば runner は失敗する", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "workflow-pipe-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const program = 'const child = require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 500)"], {stdio:["ignore","inherit","inherit"]}); process.stdout.write(String(child.pid)); process.exit(0);';
  const result = spawnSync(process.execPath, [runner, "--", process.execPath, "-e", program], {
    encoding: "utf8", timeout: 5000, env: { ...process.env, EC_HOOK_STATE_DIR: directory, EC_HOOK_RUN_TIMEOUT_MS: "150" },
  });
  const report = JSON.parse(result.stdout);
  const childPid = Number(report.stdout);
  t.after(() => {
    if (!Number.isSafeInteger(childPid) || childPid <= 1) return;
    try { process.kill(childPid, "SIGKILL"); } catch (error) {
      if (error.code !== "ESRCH") throw error;
    }
  });
  assert.equal(result.status, 1);
  assert.equal(report.error, "ETIMEDOUT");
});

test("Bearer token の全有効文字と既知値に重なる部分を表示・保存から除く", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "workflow-bearer-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  for (const { input, secret, expected } of [
    { input: "Authorization: Bearer +fixtureOpaque/segment~._-012==, next", secret: "fixtureOpaque", expected: "Authorization: Bearer [REDACTED], next" },
    { input: "Authorization: bearer prefix" + "fixtureOpaque/suffix==, next", secret: "fixtureOpaque", expected: "Authorization: bearer [REDACTED], next" },
    { input: "Authorization: Bearer prefix" + "overlapVALUE|outsideSuffix, next", secret: "overlapVALUE|outsideSuffix", expected: "Authorization: Bearer [REDACTED], next" },
    { input: "Authorization: Bearer prefix/suffix==, next", secret: "Bearer prefix", expected: "Authorization: [REDACTED], next" },
  ]) {
    const result = spawnSync(process.execPath, [runner, "--", process.execPath, "-e", "process.stdout.write(process.env.EC_TEST_INPUT);"], {
      encoding: "utf8", env: { ...process.env, EC_HOOK_STATE_DIR: directory, EC_TEST_INPUT: input,
        EC_TEST_API_KEY: secret },
    });
    assert.equal(result.status, 0);
    const report = JSON.parse(result.stdout);
    assert.equal(report.stdout, expected);
    assert.equal(JSON.parse(readFileSync(report.record_path, "utf8")).stdout, expected);
  }
});

test("長い引数を渡しても短い結果に終了コードと記録先が残る", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "workflow-arguments-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const program = `/*${"argument".repeat(3000)}*/process.stdout.write("ok");`;
  const result = spawnSync(process.execPath, [runner, "--", process.execPath, "-e", program], {
    encoding: "utf8", env: { ...process.env, EC_HOOK_STATE_DIR: directory },
  });
  assert.equal(result.status, 0);
  assert.ok(result.stdout.length < 4000);
  const report = JSON.parse(result.stdout);
  assert.equal(report.exit_code, 0);
  assert.equal(JSON.parse(readFileSync(report.record_path, "utf8")).command.at(-1), program);
});

test("既知の認証値と同じ名前でも固定の終了コードフィールドは保つ", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "workflow-schema-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const result = spawnSync(process.execPath, [runner, "--", process.execPath, "-e", 'process.stdout.write("ok");'], {
    encoding: "utf8", env: { ...process.env, EC_HOOK_STATE_DIR: directory, EC_TEST_API_KEY: "exit_code" },
  });
  const report = JSON.parse(result.stdout);
  assert.equal(report.exit_code, 0);
  assert.equal(JSON.parse(readFileSync(report.record_path, "utf8")).exit_code, 0);
});
