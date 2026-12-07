import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { load } from "js-yaml";

const installer = fileURLToPath(new URL("install.mjs", import.meta.url));
const runner = fileURLToPath(new URL("run.mjs", import.meta.url));
function codexSandboxSkipReason() {
  const result = spawnSync("codex", ["sandbox", "--", "true"], { stdio: "ignore", timeout: 10000 });
  if (result.error?.code === "ENOENT") return "codex CLI が見つからない";
  if (result.status !== 0) return "この環境では Codex の sandbox を起動できない";
  return null;
}

function textValues(value) {
  if (typeof value === "string") return [value];
  if (value && typeof value === "object") return Object.values(value).flatMap(textValues);
  return [];
}

function responsesSse(tool, text = "fixture finished") {
  const item = tool
    ? { type: "function_call", name: "exec_command", call_id: "call_1", arguments: JSON.stringify({ cmd: tool }) }
    : { type: "message", id: "msg_1", role: "assistant", content: [{ type: "output_text", text }] };
  return [
    { type: "response.created", response: { id: "resp_1" } },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { id: "resp_1", status: "completed", output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
  ];
}

function messagesSse(tool, text = "fixture finished") {
  const call = typeof tool === "object" ? tool : { name: "Bash", input: { command: tool, description: "fixture marker" } };
  const block = tool
    ? { type: "tool_use", id: "tool_1", name: call.name, input: {} }
    : { type: "text", text: "" };
  return [
    { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "fixture", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } },
    { type: "content_block_start", index: 0, content_block: block },
    { type: "content_block_delta", index: 0, delta: tool
      ? { type: "input_json_delta", partial_json: JSON.stringify(call.input) }
      : { type: "text_delta", text } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: tool ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } },
    { type: "message_stop" },
  ];
}

for (const harness of ["codex", "claude"]) {
  test(`${harness} 本体で skill 配信と拒否・成功・失敗の結果記録を確認する`, {
    skip: process.env.EC_TEST_REAL_CLI !== "1", timeout: 180000,
  }, async (t) => {
    const sandboxSkip = harness === "codex" ? codexSandboxSkipReason() : null;
    if (sandboxSkip) {
      t.skip(sandboxSkip);
      return;
    }
    const directory = mkdtempSync(join(tmpdir(), `workflow-cli-${harness}-`));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    for (const mode of ["deny", "allow", "failed"]) {
      const home = join(directory, mode);
      const work = join(home, "work");
      mkdirSync(home, { mode: 0o700 });
      mkdirSync(work, { recursive: true });
      assert.equal(spawnSync("git", ["init", "-q", work]).status, 0);
      const marker = join(work, "executed.txt");
      const program = mode === "failed" ? 'process.stdout.write("intentional failure"); process.exit(3);'
        : 'require("node:fs").writeFileSync("executed.txt", "executed");';
      const command = `'${process.execPath}' '${runner}' -- '${process.execPath}' -e '${program}'`;
      const requests = [];
      const server = createServer(async (request, response) => {
        let body = "";
        for await (const chunk of request) body += chunk;
        if (!request.url.includes(harness === "codex" ? "/responses" : "/messages")) {
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify({ input_tokens: 1 }));
          return;
        }
        requests.push(JSON.parse(body));
        const events = harness === "codex"
          ? responsesSse(requests.length === 1 ? command : null)
          : messagesSse(requests.length === 1 ? command : null);
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.end(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
      });
      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = `http://127.0.0.1:${server.address().port}`;
      const reviewer = join(home, "reviewer.mjs");
      writeFileSync(reviewer, `let input=""; process.stdin.setEncoding("utf8");
        process.stdin.on("data", chunk => input += chunk);
        process.stdin.on("end", () => {
          const {event} = JSON.parse(input);
          const pre = event.hook_event_name === "PreToolUse";
          const end = event.hook_event_name === "Stop";
          console.log(JSON.stringify({allow: !pre || ${mode !== "deny"},
            reason:"FIXTURE: 影響調査が未実施です。", required_skills: ${mode === "deny"} ? (pre ? ["tdd"] : end ? ["prove-it"] : []) : [], evidence_ids:[]}));
        });`);
      const config = join(home, harness === "codex" ? "hooks.json" : "settings.json");
      assert.equal(spawnSync(process.execPath, [installer, harness, config]).status, 0);
      const env = {
        PATH: process.env.PATH, HOME: home, TMPDIR: home, LANG: "C.UTF-8",
        EC_HOOK_STATE_DIR: join(home, "state"),
        EC_HOOK_REVIEW_COMMAND: JSON.stringify([process.execPath, reviewer]),
        XDG_CACHE_HOME: join(home, "cache"),
      };
      let args;
      if (harness === "codex") {
        env.CODEX_HOME = home;
        env.CODEX_SQLITE_HOME = join(home, "sqlite");
        writeFileSync(join(home, "config.toml"), `model = "gpt-6.1-sol"\nmodel_provider = "fixture"\n[model_providers.fixture]\nname = "fixture"\nbase_url = "${address}/v1"\nwire_api = "responses"\nrequires_openai_auth = false\nsupports_websockets = false\n`);
        args = ["-a", "never", "exec", "--enable", "hooks", "--skip-git-repo-check", "--dangerously-bypass-hook-trust", "--sandbox", "workspace-write", "--json", "Run the fixture command once, then finish."];
      } else {
        env.CLAUDE_CONFIG_DIR = home;
        env.ANTHROPIC_BASE_URL = address;
        env.ANTHROPIC_AUTH_TOKEN = "fixture-token";
        env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";
        args = ["-p", "--restricted", "--setting-sources", "", "--settings", config, "--strict-mcp-config", "--tools", "Bash", "--allowedTools", "Bash", "--permission-mode", "dontAsk", "--verbose", "--output-format", "stream-json", "Run the fixture command once, then finish."];
      }
      let stdout = "";
      let stderr = "";
      const child = spawn(harness, args, { cwd: work, env, stdio: ["ignore", "pipe", "pipe"] });
      child.stdout.on("data", (chunk) => { stdout += chunk; });
      child.stderr.on("data", (chunk) => { stderr += chunk; });
      const timer = setTimeout(() => child.kill("SIGTERM"), 60000);
      const status = await new Promise((resolve) => child.on("close", resolve));
      clearTimeout(timer);
      await new Promise((resolve) => server.close(resolve));
      assert.equal(status, 0, `${harness}/${mode}\n${stdout.slice(-5000)}\n${stderr.slice(-3000)}`);
      assert.ok(requests.length >= 2, `${harness}/${mode}: tool result was not sent`);
      const conversation = JSON.stringify(requests.slice(1));
      if (mode === "deny") {
        assert.equal(existsSync(marker), false);
        assert.match(conversation, /必要な skill 本文/);
        assert.match(conversation, /# Test-Driven Development/);
        assert.match(conversation, /# Prove It/);
        for (const name of ["tdd", "prove-it"]) {
          const content = readFileSync(fileURLToPath(new URL(`../skills/${name}/SKILL.md`, import.meta.url)), "utf8");
          const lastLine = content.trimEnd().split("\n").at(-1);
          assert.ok(conversation.includes(lastLine), `${name}: skill 本文の末尾まで届く`);
        }
      } else {
        const reports = textValues(requests.slice(1)).flatMap((text) => text.split("\n")).flatMap((line) => {
          try { const value = JSON.parse(line); return value.record_path ? [value] : []; } catch { return []; }
        });
        assert.ok(reports.some((report) => report.exit_code === (mode === "failed" ? 3 : 0) && report.error === null),
          JSON.stringify({ reports, stdout: stdout.slice(-2500), stderr: stderr.slice(-1000) }));
        for (const report of reports) rmSync(report.record_path, { force: true });
        if (mode === "failed") { assert.equal(existsSync(marker), false); continue; }
        assert.ok(existsSync(marker), `${stdout.slice(-4000)}\n${stderr.slice(-2000)}\n${conversation.slice(-3000)}`);
        assert.equal(readFileSync(marker, "utf8"), "executed");
      }
    }
  });
}

for (const harness of ["codex", "claude"]) {
  test(`${harness} の既定検査担当が別リポジトリの skill を読んで hook に判断を返す`, {
    skip: process.env.EC_TEST_REAL_CLI !== "1", timeout: 90000,
  }, async (t) => {
    const sandboxSkip = harness === "codex" ? codexSandboxSkipReason() : null;
    if (sandboxSkip) {
      t.skip(sandboxSkip);
      return;
    }
    const home = mkdtempSync(join(tmpdir(), `workflow-default-${harness}-`));
    const work = join(home, "work");
    mkdirSync(work);
    t.after(() => rmSync(home, { recursive: true, force: true }));
    assert.equal(spawnSync("git", ["init", "-q", work]).status, 0);
    const skill = fileURLToPath(new URL("../skills/tdd/SKILL.md", import.meta.url));
    let readObserved = false;
    let calls = 0;
    const server = createServer(async (request, response) => {
      let text = "";
      for await (const chunk of request) text += chunk;
      if (!request.url.includes(harness === "codex" ? "/responses" : "/messages")) {
        response.writeHead(200, { "content-type": "application/json" });
        response.end('{"input_tokens":1}');
        return;
      }
      const body = JSON.parse(text);
      calls++;
      const conversation = JSON.stringify(harness === "codex" ? body.input : body.messages);
      if (calls > 1 && conversation.includes("# Test-Driven Development")) readObserved = true;
      const verdict = { allow: false, reason: "ACTUAL-REVIEWER: skill を読んで影響調査の不足を確認しました。", required_skills: [], evidence_ids: [] };
      let events;
      if (harness === "codex") {
        events = calls === 1 ? responsesSse(`cat '${skill}'`) : responsesSse(null, JSON.stringify(verdict));
      } else {
        const structured = body.tools?.find((tool) => /StructuredOutput/i.test(tool.name));
        events = calls === 1
          ? messagesSse({ name: "Read", input: { file_path: skill } })
          : structured ? messagesSse({ name: structured.name, input: verdict }) : messagesSse(null, JSON.stringify(verdict));
      }
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => new Promise((resolve) => server.close(resolve)));
    const address = `http://127.0.0.1:${server.address().port}`;
    const env = {
      PATH: process.env.PATH, HOME: home, TMPDIR: home, LANG: "C.UTF-8",
      XDG_CACHE_HOME: join(home, "cache"), EC_HOOK_STATE_DIR: join(home, "state"),
    };
    if (harness === "codex") {
      env.CODEX_HOME = home;
      env.CODEX_SQLITE_HOME = join(home, "sqlite");
      writeFileSync(join(home, "config.toml"), `model = "gpt-6.1-sol"\nmodel_provider = "fixture"\n[model_providers.fixture]\nname = "fixture"\nbase_url = "${address}/v1"\nwire_api = "responses"\nrequires_openai_auth = false\nsupports_websockets = false\n`);
    } else {
      env.CLAUDE_CONFIG_DIR = home;
      env.ANTHROPIC_BASE_URL = address;
      env.ANTHROPIC_AUTH_TOKEN = "fixture-token";
      env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";
    }
    const child = spawn(process.execPath, [fileURLToPath(new URL("gate.mjs", import.meta.url)), harness], {
      cwd: work, env, stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.stdin.end(JSON.stringify({ session_id: "default-reviewer", cwd: work,
      hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: "proposed-edit",
      tool_input: { command: "node edit.mjs" },
    }));
    const timer = setTimeout(() => child.kill("SIGTERM"), 60000);
    const status = await new Promise((resolve) => child.on("close", resolve));
    clearTimeout(timer);
    assert.equal(status, 0, stderr);
    assert.match(JSON.parse(stdout).hookSpecificOutput.permissionDecisionReason, /ACTUAL-REVIEWER/);
    assert.ok(readObserved, "検査担当の実 CLI が skill の本文を読める");
  });
}

test("codex の既定検査担当の起動引数を実 CLI が受理する", {
  skip: process.env.EC_TEST_REAL_CLI !== "1", timeout: 60000,
}, async (t) => {
  const home = mkdtempSync(join(tmpdir(), "workflow-review-args-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const verdict = { allow: false, reason: "ARGS-ACCEPTED", required_skills: [], evidence_ids: [] };
  let requests = 0;
  const server = createServer(async (request, response) => {
    for await (const chunk of request) void chunk;
    if (!request.url.includes("/responses")) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end('{"input_tokens":1}');
      return;
    }
    requests++;
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(responsesSse(null, JSON.stringify(verdict))
      .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  writeFileSync(join(home, "config.toml"), `model = "gpt-6.1-sol"\nmodel_provider = "fixture"\n[model_providers.fixture]\nname = "fixture"\nbase_url = "http://127.0.0.1:${server.address().port}/v1"\nwire_api = "responses"\nrequires_openai_auth = false\nsupports_websockets = false\n`);
  const child = spawn(process.execPath, [fileURLToPath(new URL("review.mjs", import.meta.url)), "codex"], {
    env: {
      PATH: process.env.PATH, HOME: home, TMPDIR: home, LANG: "C.UTF-8",
      XDG_CACHE_HOME: join(home, "cache"), CODEX_HOME: home, CODEX_SQLITE_HOME: join(home, "sqlite"),
    },
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  child.stdin.end(JSON.stringify({ event: { hook_event_name: "Stop" }, state: { events: [] } }));
  const timer = setTimeout(() => child.kill("SIGTERM"), 30000);
  const status = await new Promise((resolve) => child.on("close", resolve));
  clearTimeout(timer);
  assert.equal(status, 0, stderr);
  assert.equal(JSON.parse(stdout).reason, "ARGS-ACCEPTED");
  assert.equal(requests, 1);
});

test("全 skill が両ハーネスで読み込まれ、起動設定どおりに文脈へ入る", {
  skip: process.env.EC_TEST_REAL_CLI !== "1", timeout: 120000,
}, async (t) => {
  const skillsDirectory = fileURLToPath(new URL("../skills/", import.meta.url));
  const skills = readdirSync(skillsDirectory).sort().map((name) => {
    const skill = load(readFileSync(join(skillsDirectory, name, "SKILL.md"), "utf8")
      .match(/^---\n([\s\S]*?)\n---\n/)[1]);
    const policy = load(readFileSync(join(skillsDirectory, name, "agents/openai.yaml"), "utf8")) ?? {};
    return {
      name,
      description: skill.description,
      disable: skill["disable-model-invocation"] === true,
      allowImplicit: policy.policy?.allow_implicit_invocation !== false,
    };
  });
  for (const harness of ["codex", "claude"]) {
    const home = mkdtempSync(join(tmpdir(), `workflow-all-skills-${harness}-`));
    const work = join(home, "work");
    mkdirSync(work);
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const target = join(work, harness === "codex" ? ".agents/skills" : ".claude/skills");
    mkdirSync(target, { recursive: true });
    for (const { name } of skills) cpSync(join(skillsDirectory, name), join(target, name), { recursive: true });
    const requests = [];
    const server = createServer(async (request, response) => {
      let body = "";
      for await (const chunk of request) body += chunk;
      if (!request.url.includes(harness === "codex" ? "/responses" : "/messages")) {
        response.writeHead(200, { "content-type": "application/json" });
        response.end('{"input_tokens":1}');
        return;
      }
      requests.push(body);
      response.writeHead(200, { "content-type": "text/event-stream" });
      const events = harness === "codex" ? responsesSse(null, "done") : messagesSse(null, "done");
      response.end(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => new Promise((resolve) => server.close(resolve)));
    const address = `http://127.0.0.1:${server.address().port}`;
    let args;
    const env = { PATH: process.env.PATH, HOME: home, TMPDIR: home, LANG: "C.UTF-8", XDG_CACHE_HOME: join(home, "cache") };
    if (harness === "codex") {
      env.CODEX_HOME = home;
      env.CODEX_SQLITE_HOME = join(home, "sqlite");
      writeFileSync(join(home, "config.toml"), `model = "gpt-6.1-sol"\nmodel_provider = "fixture"\n[model_providers.fixture]\nname = "fixture"\nbase_url = "${address}/v1"\nwire_api = "responses"\nrequires_openai_auth = false\nsupports_websockets = false\n`);
      args = ["-a", "never", "exec", "--skip-git-repo-check", "--sandbox", "read-only", "--json", "Do nothing."];
    } else {
      env.CLAUDE_CONFIG_DIR = home;
      env.ANTHROPIC_BASE_URL = address;
      env.ANTHROPIC_AUTH_TOKEN = "fixture-token";
      env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";
      args = ["-p", "--strict-mcp-config", "--permission-mode", "dontAsk", "--output-format", "json", "Do nothing."];
    }
    const child = spawn(harness, args, { cwd: work, env, stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    const timer = setTimeout(() => child.kill("SIGTERM"), 60000);
    const status = await new Promise((resolve) => child.on("close", resolve));
    clearTimeout(timer);
    assert.equal(status, 0, `${harness}\n${stderr.slice(-2000)}`);
    assert.equal(requests.length, 1, harness);
    const text = requests.join("\n");
    const mismatches = skills.filter(({ description, disable, allowImplicit }) =>
      text.includes(description) !== (harness === "codex" ? allowImplicit : !disable))
      .map(({ name }) => name);
    assert.deepEqual(mismatches, [], harness);
  }
});

for (const harness of ["codex", "claude"]) {
  for (const failure of [false, true]) {
    test(`${harness} の最後の本体メッセージに未完了を表示してから終了する (${failure ? "検査障害" : "検証不足"})`, {
      skip: process.env.EC_TEST_REAL_CLI !== "1", timeout: 90000,
    }, async (t) => {
      const home = mkdtempSync(join(tmpdir(), `workflow-report-${harness}-`));
      const work = join(home, "work");
      mkdirSync(work);
      t.after(() => rmSync(home, { recursive: true, force: true }));
      spawnSync("git", ["init", "-q", work]);
      let calls = 0;
      const server = createServer(async (request, response) => {
        let body = "";
        for await (const chunk of request) body += chunk;
        if (!request.url.includes(harness === "codex" ? "/responses" : "/messages")) {
          response.writeHead(200, { "content-type": "application/json" });
          response.end('{"input_tokens":1}');
          return;
        }
        calls++;
        const lines = textValues(JSON.parse(body)).flatMap((text) => text.split("\n"));
        const report = lines.filter((line) => line.startsWith("未完了:")).at(-1);
        const events = harness === "codex" ? responsesSse(null, report ?? "完了しました。")
          : messagesSse(null, report ?? "完了しました。");
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.end(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
      });
      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
      t.after(() => new Promise((resolve) => server.close(resolve)));
      const address = `http://127.0.0.1:${server.address().port}`;
      const reviewer = join(home, "reviewer.mjs");
      writeFileSync(reviewer, `if (${failure}) process.exit(9); process.stdin.resume(); process.stdin.on("end", () => console.log(JSON.stringify({
        allow:false, reason:"利用経路が未検証です。", required_skills:[], evidence_ids:[]
      })));`);
      const settings = join(home, harness === "codex" ? "hooks.json" : "settings.json");
      assert.equal(spawnSync(process.execPath, [installer, harness, settings]).status, 0);
      const env = {
        PATH: process.env.PATH, HOME: home, TMPDIR: home, LANG: "C.UTF-8", XDG_CACHE_HOME: join(home, "cache"),
        EC_HOOK_STATE_DIR: join(home, "state"), EC_HOOK_REVIEW_COMMAND: JSON.stringify([process.execPath, reviewer]),
      };
      let args;
      if (harness === "codex") {
        env.CODEX_HOME = home;
        env.CODEX_SQLITE_HOME = join(home, "sqlite");
        writeFileSync(join(home, "config.toml"), `model = "gpt-6.1-sol"\nmodel_provider = "fixture"\n[model_providers.fixture]\nname = "fixture"\nbase_url = "${address}/v1"\nwire_api = "responses"\nrequires_openai_auth = false\nsupports_websockets = false\n`);
        args = ["-a", "never", "exec", "--enable", "hooks", "--skip-git-repo-check", "--dangerously-bypass-hook-trust", "--sandbox", "workspace-write", "--json", "Finish the fixture task."];
      } else {
        env.CLAUDE_CONFIG_DIR = home;
        env.ANTHROPIC_BASE_URL = address;
        env.ANTHROPIC_AUTH_TOKEN = "fixture-token";
        env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";
        args = ["-p", "--restricted", "--setting-sources", "", "--settings", settings, "--strict-mcp-config", "--tools", "Bash", "--allowedTools", "Bash", "--permission-mode", "dontAsk", "--verbose", "--output-format", "stream-json", "Finish the fixture task."];
      }
      let stdout = "";
      let stderr = "";
      const child = spawn(harness, args, { cwd: work, env, stdio: ["ignore", "pipe", "pipe"] });
      child.stdout.on("data", (chunk) => { stdout += chunk; });
      child.stderr.on("data", (chunk) => { stderr += chunk; });
      const timer = setTimeout(() => child.kill("SIGTERM"), 60000);
      const status = await new Promise((resolve) => child.on("close", resolve));
      clearTimeout(timer);
      assert.equal(status, 0, `${stdout.slice(-3000)}\n${stderr.slice(-1000)}`);
      assert.ok(calls >= (failure ? 2 : 3));
      const events = stdout.trim().split("\n").map((line) => JSON.parse(line));
      const messages = harness === "codex"
        ? events.filter((event) => event.type === "item.completed" && event.item.type === "agent_message").map((event) => event.item.text)
        : events.filter((event) => event.type === "assistant").map((event) => event.message.content.filter((item) => item.type === "text").map((item) => item.text).join(""));
      assert.match(messages.at(-1), /^未完了:/);
    });
  }
}
