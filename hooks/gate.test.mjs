import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const gate = fileURLToPath(new URL("gate.mjs", import.meta.url));

function fixture(t, verdict, extraEnv = {}) {
  const directory = mkdtempSync(join(tmpdir(), "workflow-gate-test-"));
  const stateDirectory = mkdtempSync(join(tmpdir(), "workflow-state-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  t.after(() => rmSync(stateDirectory, { recursive: true, force: true }));
  assert.equal(spawnSync("git", ["init", "-q", directory]).status, 0);
  const reviewer = join(directory, "reviewer.mjs");
  const evaluate = typeof verdict === "function" ? verdict.toString() : `() => (${JSON.stringify(verdict)})`;
  writeFileSync(reviewer, `let input = ""; process.stdin.setEncoding("utf8");
    process.stdin.on("data", chunk => input += chunk);
    process.stdin.on("end", () => console.log(JSON.stringify((${evaluate})(JSON.parse(input)))));`);
  return {
    directory,
    stateDirectory,
    send(event, harness = "codex") {
      const result = spawnSync(process.execPath, [gate, harness], {
        input: JSON.stringify({ session_id: "session", cwd: directory, ...event }),
        encoding: "utf8",
        env: {
          ...process.env, EC_HOOK_STATE_DIR: stateDirectory,
          EC_HOOK_REVIEW_COMMAND: JSON.stringify([process.execPath, reviewer]),
          ...extraEnv,
        },
      });
      assert.equal(result.status, 0, result.stderr);
      return JSON.parse(result.stdout);
    },
  };
}

test("準備不足の編集を実行前に拒否し、理由をエージェントへ返す", () => {
  const directory = mkdtempSync(join(tmpdir(), "workflow-gate-test-"));
  try {
    const reviewer = join(directory, "reviewer.mjs");
    writeFileSync(reviewer, `process.stdin.resume();
      process.stdin.on("end", () => console.log(JSON.stringify({
        allow: false, reason: "呼び出し元の影響調査が未実施です。",
        required_skills: [], evidence_ids: []
      })));`);
    const result = spawnSync(process.execPath, [gate, "codex"], {
      input: JSON.stringify({
        hook_event_name: "PreToolUse", session_id: "first-slice",
        cwd: directory, tool_name: "apply_patch", tool_use_id: "edit-1",
        tool_input: { command: "*** Begin Patch\n*** End Patch" },
      }),
      encoding: "utf8",
      env: {
        ...process.env, EC_HOOK_STATE_DIR: join(directory, "state"),
        EC_HOOK_REVIEW_COMMAND: JSON.stringify([process.execPath, reviewer]),
      },
    });
    assert.equal(result.status, 0, result.stderr);
    const output = JSON.parse(result.stdout);
    assert.equal(output.hookSpecificOutput?.permissionDecision, "deny");
    assert.match(output.hookSpecificOutput.permissionDecisionReason, /影響調査/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("同時に起動した検査が保持するロックを解除しない", (t) => {
  const client = fixture(t, { allow: true, reason: "read", required_skills: [], evidence_ids: [] });
  const key = createHash("sha256").update(JSON.stringify(["codex", "session"])).digest("hex");
  const lock = join(client.stateDirectory, `${key}.json.lock`);
  mkdirSync(lock);
  const output = client.send({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "ls" } });
  assert.equal(output.hookSpecificOutput?.permissionDecision, "deny");
  assert.ok(existsSync(lock), "他の検査が保持するロックを残す");
});

test("実行した証拠のない検証済み申告は承認に使えない", (t) => {
  const client = fixture(t, {
    allow: true, reason: "テスト済みと申告しています。", required_skills: [],
    evidence_ids: ["claimed-test"],
  });
  const output = client.send({
    hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: "edit",
    tool_input: { command: "node edit.mjs" },
  });
  assert.equal(output.hookSpecificOutput?.permissionDecision, "deny");
  assert.match(output.hookSpecificOutput.permissionDecisionReason, /証拠/);
});

test("未読の必須 skill は本文を渡し、その回の編集は通さない", (t) => {
  const client = fixture(t, {
    allow: true, reason: "準備を進めます。", required_skills: ["tdd"], evidence_ids: [],
  });
  const output = client.send({
    hook_event_name: "PreToolUse", tool_name: "Write", tool_use_id: "edit-1",
    tool_input: { file_path: join(client.directory, "test.mjs"), content: "test" },
  }, "claude");
  assert.equal(output.hookSpecificOutput?.permissionDecision, "deny");
  assert.match(output.hookSpecificOutput.additionalContext, /# Test-Driven Development/);
  assert.match(output.hookSpecificOutput.additionalContext, /利用者の入口/);
});

test("実際のツール結果を次の検査へ渡して参照できる", (t) => {
  const client = fixture(t, ({ state }) => ({
    allow: true, reason: "呼び出し元を読んだ記録を確認しました。", required_skills: [],
    evidence_ids: state.events.length ? [state.events[0].id] : ["missing"],
  }));
  client.send({
    hook_event_name: "PostToolUse", tool_name: "Read", tool_use_id: "read-1",
    tool_input: { file_path: join(client.directory, "caller.mjs") },
    tool_response: { content: "existing caller" },
  });
  const output = client.send({
    hook_event_name: "PreToolUse", tool_name: "Write", tool_use_id: "edit-1",
    tool_input: { file_path: join(client.directory, "test.mjs"), content: "test" },
  });
  assert.deepEqual(output, {});
});

test("利用経路の検証がないまま完了しようとすると両者を作業へ戻す", (t) => {
  const client = fixture(t, {
    allow: false, reason: "CLI の利用経路をまだ検証していません。", required_skills: [], evidence_ids: [],
  });
  for (const harness of ["codex", "claude"]) {
    const output = client.send({ hook_event_name: "Stop", last_assistant_message: "完了しました。" }, harness);
    assert.equal(output.decision, "block");
    assert.match(output.reason, /利用経路/);
  }
});

test("未追跡の実装が成功後に変わったことを検査担当へ伝える", (t) => {
  const client = fixture(t, ({ state }) => ({
    allow: state.events[0].changes_since?.length === 0,
    reason: "成功後に対象コードが変わっています。", required_skills: [],
    evidence_ids: [state.events[0].id],
  }));
  writeFileSync(join(client.directory, "app.mjs"), "export const value = 1;\n");
  client.send({
    hook_event_name: "PostToolUse", tool_name: "Bash", tool_use_id: "test-1",
    tool_input: { command: "node --test app.test.mjs" }, tool_response: { exit_code: 0, stdout: "pass" },
  });
  writeFileSync(join(client.directory, "app.mjs"), "export const value = 2;\n");
  const output = client.send({ hook_event_name: "Stop" });
  assert.equal(output.decision, "block");
  assert.match(output.reason, /成功後/);
});

test("依頼を検査担当へ引き継ぎ、着手前に必要な手順を案内する", (t) => {
  const client = fixture(t, ({ state }) => ({
    allow: state.requests?.at(-1)?.prompt.includes("CLI"),
    reason: "依頼を確認しました。", required_skills: [], evidence_ids: [],
  }));
  const start = client.send({ hook_event_name: "UserPromptSubmit", prompt: "CLI を改善して" });
  assert.match(start.hookSpecificOutput?.additionalContext ?? "", /1つの振る舞い/);
  assert.deepEqual(client.send({
    hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "rg CLI" },
  }), {});
});

test("Codex の終了時には未対応フィールドを使わず skill 本文を分割して渡す", (t) => {
  const client = fixture(t, ({ state }) => ({
    allow: true, reason: "検証の準備を進めます。",
    required_skills: state.skills["prove-it"] ? [] : ["prove-it"], evidence_ids: [],
  }));
  let content = "";
  for (let index = 0; index < 5; index++) {
    const output = client.send({ hook_event_name: "Stop" });
    if (!output.decision) break;
    assert.equal(output.hookSpecificOutput, undefined);
    assert.ok(output.reason.length < 3000);
    content += output.reason;
  }
  assert.match(content, /# Prove It/);
  assert.match(content, /credentials などの秘密情報/);
});

test("同じ不足で終了を繰り返しても本体が未完了を報告するまでは終了しない", (t) => {
  const client = fixture(t, { allow: false, reason: "利用経路が未検証です。", required_skills: [], evidence_ids: [] });
  assert.equal(client.send({ hook_event_name: "Stop" }).decision, "block");
  client.send({ hook_event_name: "PostToolUse", tool_name: "Read", tool_input: { file_path: "unrelated.md" }, tool_response: "read" });
  const output = client.send({ hook_event_name: "Stop", stop_hook_active: true });
  assert.equal(output.decision, "block");
  assert.match(output.reason, /未完了:/);
  assert.equal(output.continue, undefined);
  assert.deepEqual(client.send({ hook_event_name: "Stop", stop_hook_active: true,
    last_assistant_message: "未完了: 必要な調査・検証を確認できず、工程検査を通過していません。" }), {});
});

test("入力が壊れていても非ブロックのクラッシュとして通さない", () => {
  const result = spawnSync(process.execPath, [gate, "codex"], { input: "not-json", encoding: "utf8" });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /工程検査/);
});

test("検査中のツール完了を失わず、次の検査へ渡す", (t) => {
  const client = fixture(t, ({ state }) => ({
    allow: state.events.length === 1, reason: "実行結果を参照しました。", required_skills: [],
    evidence_ids: state.events.map((entry) => entry.id),
  }));
  const key = createHash("sha256").update(JSON.stringify(["codex", "session"])).digest("hex");
  const lock = join(client.stateDirectory, `${key}.json.lock`);
  mkdirSync(lock);
  assert.deepEqual(client.send({
    hook_event_name: "PostToolUse", tool_name: "Bash", tool_use_id: "test-during-review",
    tool_input: { command: "node --test" }, tool_response: { exit_code: 0 },
  }), {});
  rmSync(lock, { recursive: true });
  assert.deepEqual(client.send({
    hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "rg caller" },
  }), {});
});

test("別ディレクトリの verifier の実行記録を親の完了検査で照合できる", (t) => {
  const client = fixture(t, ({ state }) => ({
    allow: state.events[0]?.actor === "verifier" && state.requests[0]?.prompt === "CLI を直す",
    reason: "独立した実行結果を確認しました。", required_skills: [],
    evidence_ids: state.events.map((entry) => entry.id),
  }));
  const subdirectory = join(client.directory, "package");
  mkdirSync(subdirectory);
  client.send({ hook_event_name: "UserPromptSubmit", prompt: "CLI を直す" });
  client.send({
    hook_event_name: "PostToolUse", agent_id: "verifier", cwd: subdirectory,
    tool_name: "Bash", tool_use_id: "independent-check", tool_input: { command: "node cli.mjs" },
    tool_response: { exit_code: 0, stdout: "expected output" },
  });
  assert.deepEqual(client.send({ hook_event_name: "Stop" }), {});
});

test("空白理由や schema に合わない検査応答を有効な拒否へ変換する", (t) => {
  const valid = { allow: true, reason: "read", required_skills: [], evidence_ids: [] };
  for (const verdict of [
    { ...valid, allow: false, reason: "   " },
    { ...valid, required_skills: [null] },
    { ...valid, evidence_ids: [null] },
    { ...valid, extra: "not in schema" },
  ]) {
    const client = fixture(t, verdict);
    const output = client.send({ hook_event_name: "Stop" });
    assert.equal(output.decision, "block");
    assert.ok(output.reason.trim().length > 0);
  }
});

test("依頼と現在の操作も既知の認証値をマスクして検査する", (t) => {
  const client = fixture(t, (request) => ({
    allow: !JSON.stringify(request).includes("fixture-private-value"),
    reason: "既知の認証値を含まない入力を確認しました。", required_skills: [], evidence_ids: [],
  }), { EC_TEST_API_KEY: "fixture-private-value" });
  client.send({ hook_event_name: "UserPromptSubmit", prompt: "fixture-private-value を表示しないで" });
  assert.deepEqual(client.send({
    hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "echo fixture-private-value" },
  }), {});
});

test("引用符や改行を含む既知の認証値も履歴に残さない", (t) => {
  const secret = 'fixture"\\\nprivate-value';
  const client = fixture(t, (request) => ({
    allow: JSON.parse(request.state.events[0].input).command === "echo [REDACTED]"
      && request.event.tool_input.command === "echo [REDACTED]"
      && request.state.requests[0].prompt === "keep [REDACTED]",
    reason: "JSON の前に認証値を置換しました。", required_skills: [],
    evidence_ids: request.state.events.map((entry) => entry.id),
  }), { EC_TEST_API_KEY: secret });
  client.send({ hook_event_name: "UserPromptSubmit", prompt: `keep ${secret}` });
  client.send({ hook_event_name: "PostToolUse", tool_name: "Bash", tool_use_id: "sensitive",
    tool_input: { command: `echo ${secret}` }, tool_response: "not executed: synthetic fixture" });
  assert.deepEqual(client.send({ hook_event_name: "PreToolUse", tool_name: "Bash",
    tool_input: { command: `echo ${secret}` } }), {});
});

test("既存コードの編集は検査担当が許可しても根拠の引用なしでは通さない", (t) => {
  const client = fixture(t, { allow: true, reason: "調査済みです。", required_skills: [], evidence_ids: [] });
  const path = join(client.directory, "existing.mjs");
  writeFileSync(path, "export const value = 1;\n");
  const output = client.send({
    hook_event_name: "PreToolUse", tool_name: "Write", tool_input: { file_path: path, content: "export const value = 2;" },
  });
  assert.equal(output.hookSpecificOutput?.permissionDecision, "deny");
  assert.match(output.hookSpecificOutput.permissionDecisionReason, /証拠/);
});

test("実行開始から終了までに対象コードが変わった結果を区別する", (t) => {
  for (const changed of [false, true]) {
    const client = fixture(t, ({ event, state }) => ({
      allow: event.hook_event_name !== "Stop" || (state.events[0].start_observed
        && !state.events[0].changes_during.includes("app.mjs")),
      reason: "実行中に対象コードが変わった結果は検証済みにできません。", required_skills: [],
      evidence_ids: state.events.map((entry) => entry.id),
    }));
    writeFileSync(join(client.directory, "app.mjs"), "export const value = 1;\n");
    const tool = { tool_name: "Bash", tool_use_id: "running-test", tool_input: { command: "node --test" } };
    client.send({ hook_event_name: "PreToolUse", ...tool });
    if (changed) writeFileSync(join(client.directory, "app.mjs"), "export const value = 2;\n");
    client.send({ hook_event_name: "PostToolUse", ...tool, tool_response: { exit_code: 0 } });
    const output = client.send({ hook_event_name: "Stop" });
    assert.equal(output.decision === "block", changed);
  }
});

test("同じ作業ツリーの hash 一覧を操作回数分モデルへ送らない", (t) => {
  const client = fixture(t, (request) => ({
    allow: JSON.stringify(request).length < 20000 && request.state.events.length === 4,
    reason: "重複しない検査入力を確認しました。", required_skills: [],
    evidence_ids: request.state.events.map((entry) => entry.id),
  }));
  for (let index = 0; index < 500; index++) writeFileSync(join(client.directory, `file-${index}.mjs`), "export {};\n");
  for (let index = 0; index < 4; index++) client.send({
    hook_event_name: "PostToolUse", tool_name: "Read", tool_use_id: `read-${index}`,
    tool_input: { file_path: join(client.directory, `file-${index}.mjs`) }, tool_response: "observed",
  });
  assert.deepEqual(client.send({
    hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "rg known ." },
  }), {});
});

test("証拠を集める読み取り専用ツールは検査担当が使えなくても実行できる", (t) => {
  const client = fixture(t, { allow: false, reason: "offline", required_skills: [], evidence_ids: [] });
  for (const tool_name of ["Read", "Grep", "Glob", "Skill"]) {
    assert.deepEqual(client.send({ hook_event_name: "PreToolUse", tool_name, tool_input: {} }), {});
  }
});

test("存在しない skill の応答で後続の検査を壊さない", (t) => {
  const client = fixture(t, ({ event }) => ({
    allow: true, reason: "read", evidence_ids: [],
    required_skills: event.tool_input.command === "first" ? ["tdd", "unknown-skill"] : [],
  }));
  assert.equal(client.send({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "first" } })
    .hookSpecificOutput?.permissionDecision, "deny");
  assert.deepEqual(client.send({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "second" } }), {});
});

test("日本語の履歴が大きくても索引を予算内にして調査を続けられる", (t) => {
  const client = fixture(t, (request) => ({
    allow: Buffer.byteLength(JSON.stringify(request)) <= 192 * 1024 && request.state.history_incomplete,
    reason: "必要な本文は履歴で確認します。", required_skills: [],
    evidence_ids: request.state.events.map((entry) => entry.id),
  }));
  for (let index = 0; index < 32; index++) client.send({
    hook_event_name: "PostToolUse", tool_name: "Bash", tool_use_id: `long-${index}`,
    tool_input: { command: "あ".repeat(1000) }, tool_response: "あ".repeat(3000),
  });
  assert.deepEqual(client.send({
    hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "rg caller" },
  }), {});
});

test("検査障害を記録していない本体の障害宣言で終了検査を省略しない", (t) => {
  const client = fixture(t, { allow: false, reason: "検証が未実施です。", required_skills: [], evidence_ids: [] });
  const output = client.send({ hook_event_name: "Stop", stop_hook_active: false,
    last_assistant_message: "未完了: 工程検査に失敗し、必要な調査・検証を確認できませんでした。" });
  assert.equal(output.decision, "block");
});

test("障害の報告を要求した担当だけが指定文で終了できる", (t) => {
  const client = fixture(t, () => { throw new Error("offline"); });
  assert.equal(client.send({ hook_event_name: "Stop" }).decision, "block");
  const report = "未完了: 工程検査に失敗し、必要な調査・検証を確認できませんでした。";
  assert.equal(client.send({ hook_event_name: "Stop", agent_id: "other", stop_hook_active: true,
    last_assistant_message: report }).decision, "block");
  assert.deepEqual(client.send({ hook_event_name: "Stop", stop_hook_active: true, last_assistant_message: report }), {});
});

test("検査担当が復旧しても発行済みの未完了報告を省略しない", (t) => {
  const client = fixture(t, ({ event }) => {
    if (event.last_assistant_message === "first") throw new Error("offline");
    return { allow: true, reason: "recovered", required_skills: [], evidence_ids: [] };
  });
  client.send({ hook_event_name: "Stop", last_assistant_message: "first" });
  assert.equal(client.send({ hook_event_name: "Stop", stop_hook_active: true,
    last_assistant_message: "完了しました。" }).decision, "block");
  assert.equal(client.send({ hook_event_name: "PreToolUse", tool_name: "Bash",
    tool_input: { command: "echo changed" } }).hookSpecificOutput?.permissionDecision, "deny");
  const report = "未完了: 工程検査に失敗し、必要な調査・検証を確認できませんでした。";
  assert.deepEqual(client.send({ hook_event_name: "Stop", stop_hook_active: true, last_assistant_message: report }), {});
  assert.equal(client.send({ hook_event_name: "PreToolUse", tool_name: "Bash",
    tool_input: { command: "echo changed" } }).hookSpecificOutput?.permissionDecision, "deny");
  client.send({ hook_event_name: "UserPromptSubmit", prompt: "再開してください" });
  assert.deepEqual(client.send({ hook_event_name: "PreToolUse", tool_name: "Bash",
    tool_input: { command: "echo resumed" } }), {});
});
