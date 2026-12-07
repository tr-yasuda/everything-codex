import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const reviewer = fileURLToPath(new URL("review.mjs", import.meta.url));

test("各 CLI を読み取り専用で呼び、構造化した検査結果を返す", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "workflow-review-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  for (const harness of ["codex", "claude"]) {
    writeFileSync(join(directory, harness), `#!${process.execPath}
      const fs = require("node:fs");
      const args = process.argv.slice(2);
      if (process.env.CLAUDECODE !== undefined) process.exit(9);
      const verdict = {allow:false, reason:"影響調査が必要です。", required_skills:["what-breaks"], evidence_ids:[]};
      if (${JSON.stringify(harness)} === "codex") {
        if (!args.includes("read-only") || !args.includes("hooks") || !args.includes("never") || !args.includes("--output-schema")) process.exit(9);
        fs.writeFileSync(args[args.indexOf("--output-last-message") + 1], JSON.stringify(verdict));
      } else {
        if (!args.includes("Read,Grep,Glob") || !args.includes("--strict-mcp-config") || !args.includes("--add-dir")) process.exit(9);
        console.log(JSON.stringify({structured_output:verdict}));
      }
      process.stdin.resume();
    `, { mode: 0o700 });
    const result = spawnSync(process.execPath, [reviewer, harness], {
      cwd: directory, input: JSON.stringify({ event: { hook_event_name: "Stop" }, state: { events: [] } }),
      encoding: "utf8", env: { ...process.env, PATH: `${directory}:${process.env.PATH}`, CLAUDECODE: "1" },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).allow, false);
    assert.match(JSON.parse(result.stdout).reason, /影響調査/);
  }
});

function fakeCli(t, source) {
  const directory = mkdtempSync(join(tmpdir(), "workflow-review-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, "codex"), `#!${process.execPath}\n${source}`, { mode: 0o700 });
  return spawnSync(process.execPath, [reviewer, "codex"], {
    cwd: directory, input: JSON.stringify({ event: { hook_event_name: "Stop" }, state: { events: [] } }),
    encoding: "utf8", env: { ...process.env, PATH: `${directory}:${process.env.PATH}` },
  });
}

test("検査担当の CLI が失敗したら成功扱いにしない", (t) => {
  const result = fakeCli(t, "process.stdin.resume(); process.exit(3);");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /CLI が終了しました \(code=3\)/);
});

test("検査担当が schema に合わない応答を返したら成功扱いにしない", (t) => {
  const result = fakeCli(t, `const fs = require("node:fs");
    const args = process.argv.slice(2);
    fs.writeFileSync(args[args.indexOf("--output-last-message") + 1], JSON.stringify({allow:"yes", reason:"ok", required_skills:[], evidence_ids:[]}));
    process.stdin.resume();`);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /応答を解釈できませんでした/);
});

test("EC_HOOK_REVIEW_ARGS の追加引数を検査担当へ渡す", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "workflow-review-args-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, "claude"), `#!${process.execPath}
    const args = process.argv.slice(2);
    if (args[args.indexOf("--model") + 1] !== "probe") process.exit(9);
    console.log(JSON.stringify({structured_output:{allow:false, reason:"追加引数を確認しました。", required_skills:[], evidence_ids:[]}}));
    process.stdin.resume();`, { mode: 0o700 });
  const result = spawnSync(process.execPath, [reviewer, "claude"], {
    cwd: directory, input: JSON.stringify({ event: { hook_event_name: "Stop" }, state: { events: [] } }),
    encoding: "utf8",
    env: { ...process.env, PATH: `${directory}:${process.env.PATH}`, EC_HOOK_REVIEW_ARGS: '["--model","probe"]' },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).reason, "追加引数を確認しました。");
});

test("EC_HOOK_REVIEW_ARGS が不正なら検査担当を起動せずに失敗する", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "workflow-review-bad-args-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, "claude"), `#!${process.execPath}\nprocess.exit(9);`, { mode: 0o700 });
  for (const value of ["{broken", '"text"', "[1]"]) {
    const result = spawnSync(process.execPath, [reviewer, "claude"], {
      cwd: directory, input: JSON.stringify({ event: { hook_event_name: "Stop" }, state: { events: [] } }),
      encoding: "utf8",
      env: { ...process.env, PATH: `${directory}:${process.env.PATH}`, EC_HOOK_REVIEW_ARGS: value },
    });
    assert.equal(result.status, 1, value);
    assert.match(result.stderr, /EC_HOOK_REVIEW_ARGS/, value);
  }
});
