import assert from "node:assert/strict";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const installer = fileURLToPath(new URL("install.mjs", import.meta.url));

test("既存設定と hooks を保持して両者へ追加し、再実行で重複させない", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "workflow-install-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  for (const harness of ["codex", "claude"]) {
    const path = join(directory, `${harness}.json`);
    const original = { theme: "dark", hooks: { PreToolUse: [{ hooks: [{ type: "command", command: "existing-check" }] }] } };
    writeFileSync(path, JSON.stringify(original));
    for (let index = 0; index < 2; index++) {
      const result = spawnSync(process.execPath, [installer, harness, path], { encoding: "utf8" });
      assert.equal(result.status, 0, result.stderr);
    }
    const settings = JSON.parse(readFileSync(path, "utf8"));
    assert.equal(settings.theme, "dark");
    assert.equal(statSync(path).mode & 0o777, 0o600);
    const expected = [
      "PostToolUse", "PreToolUse", "SessionStart", "Stop", "SubagentStart", "SubagentStop", "UserPromptSubmit",
    ];
    if (harness === "claude") expected.push("PostToolUseFailure", "PreSkillShellCommand");
    assert.deepEqual(Object.keys(settings.hooks).sort(), expected.sort());
    assert.deepEqual(settings.hooks.PreToolUse[0], original.hooks.PreToolUse[0]);
    assert.equal(settings.hooks.PreToolUse.length, 2);
    assert.equal(settings.hooks.Stop.length, 1);
    assert.equal(settings.hooks.SubagentStop.length, 1);
    assert.match(settings.hooks.Stop[0].hooks[0].command, new RegExp(`gate\\.mjs'? ${harness}$`));
    if (harness === "claude") {
      assert.equal(settings.hooks.PreToolUse[1].hooks[0].onFailure, "block");
      assert.equal(settings.hooks.PreSkillShellCommand[0].hooks[0].onFailure, "block");
      assert.equal(settings.hooks.UserPromptSubmit[0].hooks[0].onFailure, "block");
      assert.equal(settings.hooks.PreToolUse[1].hooks[0].additionalContextLimit, undefined);
      assert.equal(settings.hooks.PreSkillShellCommand.length, 1);
      assert.equal(settings.hooks.PostToolUseFailure.length, 1);
    } else {
      assert.equal(settings.hooks.PreToolUse[1].hooks[0].additionalContextLimit, 12000);
      assert.equal(settings.hooks.Stop[0].hooks[0].additionalContextLimit, undefined);
    }
  }
});

test("宣言的に管理された設定へのリンクを置き換えない", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "workflow-managed-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const source = join(directory, "managed.json");
  const target = join(directory, "settings.json");
  writeFileSync(source, "{}\n");
  symlinkSync(source, target);
  const result = spawnSync(process.execPath, [installer, "claude", target], { encoding: "utf8" });
  assert.notEqual(result.status, 0);
  assert.ok(lstatSync(target).isSymbolicLink());
  assert.equal(readFileSync(source, "utf8"), "{}\n");
  rmSync(source);
  const broken = spawnSync(process.execPath, [installer, "claude", target], { encoding: "utf8" });
  assert.notEqual(broken.status, 0);
  assert.ok(lstatSync(target).isSymbolicLink());
});

test("壊れた設定 JSON は変更せずに明確なエラーで止まる", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "workflow-broken-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "hooks.json");
  for (const content of ["{ broken\n", "null\n", "[]\n"]) {
    writeFileSync(path, content);
    const result = spawnSync(process.execPath, [installer, "codex", path], { encoding: "utf8" });
    assert.equal(result.status, 1, content);
    assert.match(result.stderr, /hooks\.json.*JSON を読み取れません/);
    assert.equal(readFileSync(path, "utf8"), content);
  }
});

test("設定先がディレクトリなら書き込まずに失敗する", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "workflow-directory-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "settings");
  mkdirSync(path);
  const result = spawnSync(process.execPath, [installer, "codex", path], { encoding: "utf8" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /ディレクトリ/);
  assert.deepEqual(readdirSync(path), []);
});

test("設定を書き込めない場所では明確なエラーで止まる", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "workflow-read-only-test-"));
  chmodSync(directory, 0o500);
  let writable = true;
  try {
    writeFileSync(join(directory, "probe"), "");
  } catch {
    writable = false;
  }
  t.after(() => {
    chmodSync(directory, 0o700);
    rmSync(directory, { recursive: true, force: true });
  });
  if (writable) {
    t.skip("root 権限では書き込み拒否を再現できない");
    return;
  }
  const path = join(directory, "settings.json");
  const result = spawnSync(process.execPath, [installer, "codex", path], { encoding: "utf8" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /書き込めませんでした/);
  assert.equal(lstatSync(path, { throwIfNoEntry: false }), undefined);
});

test("使い方に合わない引数では設定を書かずに失敗する", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "workflow-usage-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "hooks.json");
  const result = spawnSync(process.execPath, [installer, "codex"], { encoding: "utf8" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /使い方/);
  assert.equal(lstatSync(path, { throwIfNoEntry: false }), undefined);
});
