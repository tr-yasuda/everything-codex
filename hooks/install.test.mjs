import assert from "node:assert/strict";
import { lstatSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
    assert.deepEqual(settings.hooks.PreToolUse[0], original.hooks.PreToolUse[0]);
    assert.equal(settings.hooks.PreToolUse.length, 2);
    assert.equal(settings.hooks.Stop.length, 1);
    assert.equal(settings.hooks.SubagentStop.length, 1);
    if (harness === "claude") {
      assert.equal(settings.hooks.PreToolUse[1].hooks[0].onFailure, "block");
      assert.equal(settings.hooks.PreSkillShellCommand.length, 1);
      assert.equal(settings.hooks.PostToolUseFailure.length, 1);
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
