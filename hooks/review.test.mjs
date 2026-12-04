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
      const verdict = {allow:false, reason:"影響調査が必要です。", required_skills:["what-breaks"], evidence_ids:[]};
      if (${JSON.stringify(harness)} === "codex") {
        if (!args.includes("read-only") || !args.includes("hooks") || !args.includes("never")) process.exit(9);
        fs.writeFileSync(args[args.indexOf("--output-last-message") + 1], JSON.stringify(verdict));
      } else {
        if (!args.includes("Read,Grep,Glob") || !args.includes("--strict-mcp-config") || !args.includes("--add-dir")) process.exit(9);
        console.log(JSON.stringify({structured_output:verdict}));
      }
      process.stdin.resume();
    `, { mode: 0o700 });
    const result = spawnSync(process.execPath, [reviewer, harness], {
      cwd: directory, input: JSON.stringify({ event: { hook_event_name: "Stop" }, state: { events: [] } }),
      encoding: "utf8", env: { ...process.env, PATH: `${directory}:${process.env.PATH}` },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).allow, false);
    assert.match(JSON.parse(result.stdout).reason, /影響調査/);
  }
});
