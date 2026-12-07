import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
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
  writeFileSync(reviewer, `import { chmodSync, readFileSync, writeFileSync } from "node:fs";
    let input = ""; process.stdin.setEncoding("utf8");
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

test("本人所有でない、または権限の緩い保存先へ記録しない", (t) => {
  const client = fixture(t, { allow: true, reason: "read", required_skills: [], evidence_ids: [] });
  chmodSync(client.stateDirectory, 0o777);
  const output = client.send({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: "edit", tool_input: { command: "ls" } });
  assert.equal(output.hookSpecificOutput?.permissionDecision, "deny");
  assert.match(output.hookSpecificOutput.permissionDecisionReason, /保存先/);
  assert.deepEqual(readdirSync(client.stateDirectory), []);
});

test("以前の形式の履歴でも skill の配信を続けられる", (t) => {
  const client = fixture(t, { allow: true, reason: "read", required_skills: ["tdd"], evidence_ids: [] });
  const key = createHash("sha256").update(JSON.stringify(["codex", "session"])).digest("hex");
  writeFileSync(join(client.stateDirectory, `${key}.json`), JSON.stringify({ contexts: { main: {} } }));
  const output = client.send({
    hook_event_name: "PreToolUse", tool_name: "Write", tool_use_id: "edit",
    tool_input: { file_path: join(client.directory, "new.mjs"), content: "x" },
  });
  assert.equal(output.hookSpecificOutput?.permissionDecision, "deny");
  assert.match(output.hookSpecificOutput.permissionDecisionReason, /skill 本文/);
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

test("終了時のロック競合は障害報告に固定せず、解放後に再検査できる", (t) => {
  for (const harness of ["codex", "claude"]) {
    for (const hook_event_name of ["Stop", "SubagentStop"]) {
      const client = fixture(t, { allow: true, reason: "verified", required_skills: [], evidence_ids: [] });
      const key = createHash("sha256").update(JSON.stringify([harness, "session"])).digest("hex");
      const lock = join(client.stateDirectory, `${key}.json.lock`);
      mkdirSync(lock);
      const event = { hook_event_name, agent_id: "verifier", last_assistant_message: "完了しました。" };
      const denied = client.send(event, harness);
      assert.equal(denied.decision, "block");
      assert.match(denied.reason, /再試行/);
      assert.ok(existsSync(lock));
      rmSync(lock, { recursive: true });
      assert.deepEqual(client.send(event, harness), {});
    }
  }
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

test("submodule の作業ツリー・checkout・親 index の変更を検査へ渡す", (t) => {
  for (const change of ["worktree", "checkout", "index", "prototype", "carriage-return", "unrelated-incomplete", "unreadable"]) {
    const client = fixture(t, change === "unreadable" ? ({ state, snapshot }) => ({
      allow: state.events.length === 0 || snapshot.incomplete_paths.includes("dependency"),
      reason: "取得不能な子を不完全として確認しました。", required_skills: [], evidence_ids: [],
    }) : ({ state }) => ({
      allow: state.events.length === 0 || state.events[0].changes_since?.some((name) => ["dependency", "dependency\r", "__proto__"].includes(name)),
      reason: "submodule の変更を確認しました。", required_skills: [],
      evidence_ids: state.events.map((entry) => entry.id),
    }));
    const source = mkdtempSync(join(tmpdir(), "workflow-submodule-source-"));
    t.after(() => rmSync(source, { recursive: true, force: true }));
    const git = (cwd, ...args) => {
      const result = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
      assert.equal(result.status, 0, result.stderr);
      return result.stdout.trim();
    };
    git(source, "init", "-q");
    writeFileSync(join(source, "value.mjs"), "export const value = 1;\n");
    git(source, "add", "value.mjs");
    git(source, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "first");
    const first = git(source, "rev-parse", "HEAD");
    git(source, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "second");
    const second = git(source, "rev-parse", "HEAD");
    const moduleName = change === "prototype" ? "__proto__" : change === "carriage-return" ? "dependency\r" : "dependency";
    if (change === "carriage-return") git(client.directory, "clone", "-q", source, moduleName);
    else git(client.directory, "-c", "protocol.file.allow=always", "submodule", "add", "-q", source, moduleName);
    const child = join(client.directory, moduleName);
    git(child, "checkout", "-q", first);
    git(client.directory, "update-index", "--add", "--cacheinfo", `160000,${first},${moduleName}`);
    if (change === "unrelated-incomplete") git(client.directory, "update-index", "--add", "--cacheinfo", `160000,${first},missing-dependency`);
    client.send({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: "test", tool_input: { command: "node test.mjs" } });
    client.send({ hook_event_name: "PostToolUse", tool_name: "Bash", tool_use_id: "test", tool_response: { exit_code: 0 } });
    if (["worktree", "prototype", "carriage-return", "unrelated-incomplete"].includes(change)) writeFileSync(join(child, "value.mjs"), "export const value = 3;\n");
    if (change === "unreadable") {
      const gitDirectory = git(child, "rev-parse", "--absolute-git-dir");
      writeFileSync(join(gitDirectory, "index"), "broken");
    }
    if (change === "checkout") git(child, "checkout", "-q", second);
    if (change === "index") git(client.directory, "update-index", "--cacheinfo", `160000,${second},dependency`);
    assert.deepEqual(client.send({ hook_event_name: "Stop" }), {}, change);
  }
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

test("Claude の終了時は skill 本文を一度に渡す", (t) => {
  const client = fixture(t, { allow: false, reason: "未検証です。", required_skills: ["prove-it"], evidence_ids: [] });
  const output = client.send({ hook_event_name: "Stop" }, "claude");
  assert.equal(output.decision, "block");
  assert.match(output.reason, /必要な skill 本文を渡しました/);
  assert.match(output.hookSpecificOutput?.additionalContext ?? "", /# Prove It/);
});

test("長い依頼の索引が省略されても履歴から末尾の制約を確認できる", (t) => {
  const client = fixture(t, ({ state, history_file }) => ({
    allow: state.history_incomplete && state.requests.at(-1).prompt.length === 2000
      && JSON.parse(readFileSync(history_file, "utf8")).requests
        .find((request) => request.id === state.requests.at(-1).id).prompt.endsWith("最新の末尾制約を保持"),
    reason: "元の履歴で依頼全文を照合しました。", required_skills: [], evidence_ids: [],
  }));
  client.send({ hook_event_name: "UserPromptSubmit", prompt: "あ".repeat(17000) + "末尾の制約を保持" });
  client.send({ hook_event_name: "UserPromptSubmit", prompt: "あ".repeat(17000) + "最新の末尾制約を保持" });
  assert.deepEqual(client.send({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "rg requirement" } }), {});
});

test("大量の追跡不能なパスは索引を縮め、保存した snapshot から全文を読める", (t) => {
  const client = fixture(t, (request) => ({
    allow: request.snapshot.incomplete_paths_truncated
      && request.state.events[0].changes_since_incomplete
      && JSON.parse(readFileSync(request.history_file, "utf8")).snapshots[request.snapshot.id].incomplete_paths.length === 100
      && Buffer.byteLength(JSON.stringify(request)) <= 192 * 1024,
    reason: "不完全なパスの索引と全文を照合しました。", required_skills: [], evidence_ids: [],
  }));
  const entries = Array.from({ length: 100 }, (_, index) => `160000 ${"1".repeat(40)}\t${"part/".repeat(400)}${index}\0`).join("");
  const indexed = spawnSync("git", ["update-index", "-z", "--index-info"], { cwd: client.directory, input: entries, encoding: "utf8" });
  assert.equal(indexed.status, 0, indexed.stderr);
  client.send({ hook_event_name: "PostToolUse", tool_name: "Read", tool_use_id: "read", tool_response: "observed" });
  assert.deepEqual(client.send({ hook_event_name: "Stop" }), {});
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

test("理由が変わっても同じ状態で6回目の終了は未完了報告を要求する", (t) => {
  const client = fixture(t, ({ event }) => ({
    allow: false, reason: `未検証: ${event.last_assistant_message}`, required_skills: [], evidence_ids: [],
  }));
  for (let attempt = 0; attempt < 5; attempt++) {
    const output = client.send({ hook_event_name: "Stop", stop_hook_active: true, last_assistant_message: `attempt ${attempt}` });
    assert.equal(output.decision, "block");
    assert.doesNotMatch(output.reason, /未完了:/);
  }
  const output = client.send({ hook_event_name: "Stop", stop_hook_active: true, last_assistant_message: "attempt 5" });
  assert.match(output.reason, /未完了:/);
});

test("配信済み skill は依頼の送信では忘れず、session の開始では分ける", (t) => {
  const client = fixture(t, { allow: true, reason: "ok", required_skills: ["tdd"], evidence_ids: [] });
  const edit = (id) => ({
    hook_event_name: "PreToolUse", tool_name: "Write", tool_use_id: id,
    tool_input: { file_path: join(client.directory, `${id}.mjs`), content: "x" },
  });
  assert.match(client.send(edit("a")).hookSpecificOutput.permissionDecisionReason, /skill 本文/);
  assert.deepEqual(client.send(edit("b")), {});
  client.send({ hook_event_name: "UserPromptSubmit", prompt: "続けて" });
  assert.deepEqual(client.send(edit("c")), {});
  client.send({ hook_event_name: "SessionStart", source: "clear" });
  assert.match(client.send(edit("d")).hookSpecificOutput.permissionDecisionReason, /skill 本文/);
});

test("入力が壊れていても非ブロックのクラッシュとして通さない", () => {
  const result = spawnSync(process.execPath, [gate, "codex"], { input: "not-json", encoding: "utf8" });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /工程検査/);
});

test("イベントの型が想定外でもクラッシュせず拒否する", (t) => {
  const client = fixture(t, { allow: true, reason: "ok", required_skills: [], evidence_ids: [] });
  const output = client.send({
    hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: "typed",
    agent_id: 7, tool_input: "raw string",
  });
  assert.equal(output.hookSpecificOutput?.permissionDecision, "deny");
  assert.match(output.hookSpecificOutput.permissionDecisionReason, /検査に失敗しました/);
});

test("検査方針の応答項目が schema と一致する", () => {
  const policy = readFileSync(fileURLToPath(new URL("review-policy.md", import.meta.url)), "utf8");
  const fields = [...policy.split("## 応答")[1].matchAll(/^- `([a-z_]+)`:/gm)]
    .map((match) => match[1]).sort();
  const schema = JSON.parse(readFileSync(fileURLToPath(new URL("verdict.schema.json", import.meta.url)), "utf8"));
  assert.deepEqual(fields, Object.keys(schema.properties).sort());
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

test("構造化入力のキーと検査担当の理由に含まれる認証値も残さない", (t) => {
  const client = fixture(t, (request) => ({
    allow: false,
    reason: JSON.stringify(request).includes("+keyOpaque/segment==") ? "入力のキーに値が残っています。" : "追加確認: Bearer +reviewOpaque/segment==",
    required_skills: [], evidence_ids: [],
  }));
  client.send({ hook_event_name: "PostToolUse", tool_name: "Read", tool_use_id: "private-key",
    tool_input: { "Bearer +keyOpaque/segment==": "synthetic" }, tool_response: "observed" });
  const output = client.send({ hook_event_name: "Stop" });
  assert.equal(output.reason, "追加確認: Bearer [REDACTED]");
  const key = createHash("sha256").update(JSON.stringify(["codex", "session"])).digest("hex");
  const history = readFileSync(join(client.stateDirectory, `${key}.json`), "utf8");
  assert.ok(!history.includes("+keyOpaque/segment=="));
  assert.ok(!history.includes("+reviewOpaque/segment=="));
});

test("既知の認証値と同じ名前でも検査応答の固定フィールドは保つ", (t) => {
  const client = fixture(t, { allow: true, reason: "verified", required_skills: [], evidence_ids: [] }, { EC_TEST_API_KEY: "required_skills" });
  assert.deepEqual(client.send({ hook_event_name: "Stop" }), {});
});

test("認証値を伏せたキーが同じ名前になっても複数の観測値を保持する", (t) => {
  const client = fixture(t, ({ state }) => ({
    allow: [state.events[0].input, state.events[0].result].every((text) =>
      JSON.stringify(Object.values(JSON.parse(text)).map((value) => value.validated)) === "[false,true,false]"),
    reason: "複数の観測値が残っています。", required_skills: [], evidence_ids: [],
  }));
  const values = {
    "Bearer +firstKey/opaque==": { validated: false },
    "Bearer +secondKey/opaque==": { validated: true },
    "Bearer +thirdKey/opaque==": { validated: false },
  };
  client.send({ hook_event_name: "PostToolUse", tool_name: "Read", tool_use_id: "both", tool_input: values, tool_response: values });
  assert.deepEqual(client.send({ hook_event_name: "Stop" }), {});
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

test("apply_patch での既存コード編集も根拠の引用なしでは通さない", (t) => {
  const client = fixture(t, { allow: true, reason: "調査済みです。", required_skills: [], evidence_ids: [] });
  writeFileSync(join(client.directory, "existing.mjs"), "export const value = 1;\n");
  const output = client.send({
    hook_event_name: "PreToolUse", tool_name: "apply_patch", tool_use_id: "patch-1",
    tool_input: { command: "*** Begin Patch\n*** Update File: existing.mjs\n@@\n-export const value = 1;\n+export const value = 2;\n*** End Patch" },
  });
  assert.equal(output.hookSpecificOutput?.permissionDecision, "deny");
  assert.match(output.hookSpecificOutput.permissionDecisionReason, /証拠/);
});

test("検査中に作業ツリーが変わった結果は通さない", (t) => {
  const client = fixture(t, () => {
    writeFileSync("changed-during-review.txt", "changed");
    return { allow: true, reason: "問題ありません。", required_skills: [], evidence_ids: [] };
  });
  const output = client.send({
    hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: "review-1",
    tool_input: { command: "node --test" },
  });
  assert.equal(output.hookSpecificOutput?.permissionDecision, "deny");
  assert.match(output.hookSpecificOutput.permissionDecisionReason, /検査中にファイルが変わりました/);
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

test("検査障害の記録を保存できなくても終了は拒否する", (t) => {
  const client = fixture(t, ({ history_file }) => {
    chmodSync(dirname(history_file), 0o500);
    throw new Error("review failed");
  });
  const output = client.send({ hook_event_name: "Stop", last_assistant_message: "完了しました。" });
  chmodSync(client.stateDirectory, 0o700);
  assert.equal(output.decision, "block");
  assert.match(output.reason, /未完了/);
});

test("障害の報告を要求した担当だけが指定文で終了できる", (t) => {
  const client = fixture(t, () => { throw new Error("offline"); });
  assert.equal(client.send({ hook_event_name: "Stop" }).decision, "block");
  const report = "未完了: 工程検査に失敗し、必要な調査・検証を確認できませんでした。";
  assert.equal(client.send({ hook_event_name: "Stop", agent_id: "other", stop_hook_active: true,
    last_assistant_message: report }).decision, "block");
  assert.deepEqual(client.send({ hook_event_name: "Stop", stop_hook_active: true, last_assistant_message: report }), {});
});

test("直近32件を超える履歴は索引を絞り、履歴に残す", (t) => {
  const client = fixture(t, ({ state }) => ({
    allow: state.events.length === 32 && state.history_incomplete === true,
    reason: "索引と履歴の長さを確認しました。", required_skills: [], evidence_ids: [],
  }));
  for (let index = 0; index < 33; index++) {
    client.send({
      hook_event_name: "PostToolUse", tool_name: "Read", tool_use_id: `read-${index}`,
      tool_input: { file_path: `f-${index}.md` }, tool_response: "read",
    });
  }
  assert.deepEqual(client.send({ hook_event_name: "Stop" }), {});
});

test("切り捨てたツール出力を完全な証拠として渡さない", (t) => {
  const client = fixture(t, ({ state, history_file }) => {
    const stored = JSON.parse(readFileSync(history_file, "utf8")).events[0].result;
    return {
      allow: state.events[0].details_in_history === true
        && stored.endsWith("[TRUNCATED: evidence incomplete]"),
      reason: "出力が切り捨てられています。", required_skills: [], evidence_ids: [],
    };
  });
  client.send({
    hook_event_name: "PostToolUse", tool_name: "Read", tool_use_id: "big",
    tool_input: { file_path: "big.md" }, tool_response: "a".repeat(16001),
  });
  assert.deepEqual(client.send({ hook_event_name: "Stop" }), {});
});

test("64件を超える変更は索引を絞り、省略を明示する", (t) => {
  const client = fixture(t, ({ state }) => ({
    allow: state.events[0].changes_since.length === 64
      && state.events[0].changes_since_incomplete === true,
    reason: "変更一覧の省略を確認しました。", required_skills: [], evidence_ids: [],
  }));
  client.send({
    hook_event_name: "PostToolUse", tool_name: "Read", tool_use_id: "read",
    tool_input: { file_path: "x.md" }, tool_response: "read",
  });
  for (let index = 0; index < 65; index++) writeFileSync(join(client.directory, `changed-${index}.mjs`), "x");
  assert.deepEqual(client.send({ hook_event_name: "Stop" }), {});
});

test("索引で省いた入力は詳細が履歴にあると示す", (t) => {
  const client = fixture(t, ({ state, history_file }) => {
    const stored = JSON.parse(readFileSync(history_file, "utf8")).events[0];
    return {
      allow: state.events[0].input.length === 1000
        && state.events[0].details_in_history === true
        && JSON.parse(stored.input).command.length === 987,
      reason: "入力の省略を確認しました。", required_skills: [], evidence_ids: [],
    };
  });
  client.send({
    hook_event_name: "PostToolUse", tool_name: "Bash", tool_use_id: "big-input",
    tool_input: { command: "a".repeat(987) }, tool_response: "ok",
  });
  assert.deepEqual(client.send({ hook_event_name: "Stop" }), {});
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
