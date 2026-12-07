import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { redact, redactValue } from "./redact.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const runnerCommand = [process.execPath, join(root, "hooks/run.mjs")]
  .map((value) => `'${value.replaceAll("'", "'\"'\"'")}'`).join(" ");
const incompleteReport = "未完了: 必要な調査・検証を確認できず、工程検査を通過していません。";
const failedReport = "未完了: 工程検査に失敗し、必要な調査・検証を確認できませんでした。";
const reportInstruction = (text) => "完了として終了できません。次のコードブロック内の文だけを出力してください。"
  + "コードブロックの記号、装飾、追記は出力しないでください。\n```\n" + text + "\n```";
const hash = (text) => createHash("sha256").update(text).digest("hex");
const EVENT_INDEX_LIMIT = 32;
const REQUEST_INDEX_LIMIT = 8;
const PROMPT_INDEX_LIMIT = 2000;
const EVIDENCE_TEXT_LIMIT = 16000;
const INPUT_INDEX_LIMIT = 1000;
const RESULT_INDEX_LIMIT = 2000;
const CHANGE_INDEX_LIMIT = 64;
const INCOMPLETE_INDEX_BYTES = 4096;
const REQUEST_LIMIT_BYTES = 192 * 1024;
const HISTORY_LIMIT_BYTES = 64 * 1024 * 1024;
const input = await new Promise((resolve) => {
  let text = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => { text += chunk; });
  process.stdin.on("end", () => resolve(text));
});
let event;
try {
  event = JSON.parse(input);
  if (!event || typeof event.session_id !== "string" || typeof event.cwd !== "string"
    || !["codex", "claude"].includes(process.argv[2])) throw new Error("Invalid hook input");
} catch {
  process.stderr.write("工程検査の入力を解釈できないため、実行を拒否します。\n");
  process.exit(2);
}

function deny(reason) {
  if (!["PreToolUse", "PreSkillShellCommand"].includes(event.hook_event_name)) {
    return { decision: "block", reason };
  }
  return {
    hookSpecificOutput: {
      hookEventName: event.hook_event_name,
      permissionDecision: "deny",
      permissionDecisionReason: reason,
    },
  };
}

function evidenceText(value) {
  const text = JSON.stringify(redactValue(value ?? null, { keys: true }));
  return text.length > EVIDENCE_TEXT_LIMIT
    ? `${text.slice(0, EVIDENCE_TEXT_LIMIT)}\n[TRUNCATED: evidence incomplete]` : text;
}

function snapshot(cwd, expectedRoot) {
  const top = spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8" });
  if (top.status !== 0) return null;
  const directory = top.stdout.replace(/\n$/, "");
  if (expectedRoot && directory !== expectedRoot) return null;
  const result = spawnSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], {
    cwd: directory, encoding: "utf8", maxBuffer: 8 * 1024 * 1024,
  });
  if (result.status !== 0) throw new Error("Cannot inspect worktree");
  const index = spawnSync("git", ["ls-files", "--stage", "-z"], { cwd: directory, encoding: "utf8", maxBuffer: 8 * 1024 * 1024 });
  if (index.status !== 0) throw new Error("Cannot inspect submodules");
  const submodules = new Map();
  for (const entry of index.stdout.split("\0").filter(Boolean)) {
    const separator = entry.indexOf("\t");
    const [mode, oid, stage] = entry.slice(0, separator).split(" ");
    if (mode === "160000") {
      const name = entry.slice(separator + 1);
      submodules.set(name, [...(submodules.get(name) ?? []), { oid, stage }]);
    }
  }
  const files = Object.create(null);
  const incomplete_paths = [];
  for (const name of [...new Set(result.stdout.split("\0").filter(Boolean))].sort()) {
    const path = join(directory, name);
    const links = submodules.get(name);
    if (links) {
      let nested = null;
      if (links.length === 1 && links[0].stage === "0") {
        try {
          if (existsSync(path) && lstatSync(path).isDirectory()) nested = snapshot(path, path);
        } catch { nested = null; }
      }
      const head = nested ? spawnSync("git", ["rev-parse", "HEAD"], { cwd: path, encoding: "utf8" }) : null;
      if (!nested || incompletePaths(nested).length || head?.status !== 0) incomplete_paths.push(name);
      files[name] = `submodule:${hash(JSON.stringify({ links, head: head?.stdout.trim() ?? null, nested }))}`;
      continue;
    }
    if (!existsSync(path)) { files[name] = "deleted"; continue; }
    const stat = lstatSync(path);
    if (stat.isDirectory()) { files[name] = "directory"; incomplete_paths.push(name); continue; }
    const content = stat.isSymbolicLink() ? readlinkSync(path) : readFileSync(path);
    files[name] = `${stat.mode}:${hash(content)}`;
  }
  return { root: directory, files, incomplete_paths };
}

function incompletePaths(value) {
  return value?.incomplete_paths ?? Object.entries(value?.files ?? {})
    .filter(([, digest]) => digest === "directory").map(([name]) => name);
}

function incompleteIndex(value) {
  const paths = incompletePaths(value);
  const indexed = [];
  let bytes = 0;
  for (const path of paths) {
    bytes += Buffer.byteLength(JSON.stringify(path));
    if (bytes > INCOMPLETE_INDEX_BYTES) break;
    indexed.push(path);
  }
  return { paths: indexed, truncated: indexed.length !== paths.length };
}

function editsExistingCode(event) {
  const paths = [];
  if (["Write", "Edit", "NotebookEdit"].includes(event.tool_name) && event.tool_input?.file_path) {
    paths.push(event.tool_input.file_path);
  }
  if (event.tool_name === "apply_patch") {
    for (const match of (event.tool_input?.command ?? "").matchAll(/^\*\*\* (?:Update|Delete) File: (.+)$/gm)) paths.push(match[1]);
  }
  return paths.some((path) => !/\.(?:md|txt)$/i.test(path)
    && existsSync(isAbsolute(path) ? path : resolve(event.cwd, path)));
}

function changedFiles(before, after) {
  if (!before || !after || before.root !== after.root) return null;
  return [...new Set([...Object.keys(before.files), ...Object.keys(after.files)])]
    .filter((name) => before.files[name] !== after.files[name]);
}

function rememberSnapshot(state, value) {
  if (!value) return null;
  const id = hash(JSON.stringify(value));
  state.snapshots ??= {};
  state.snapshots[id] ??= value;
  return id;
}

function saveState(path, state) {
  const text = JSON.stringify(state, null, 2);
  if (Buffer.byteLength(text) > HISTORY_LIMIT_BYTES) throw new Error("History exceeds storage limit");
  const temporary = `${path}.${process.pid}`;
  writeFileSync(temporary, text, { mode: 0o600 });
  renameSync(temporary, path);
}

function reviewRequest(event, state, context, current, path) {
  const entries = state.events.slice(-EVENT_INDEX_LIMIT).map((entry) => {
    const changes = changedFiles(state.snapshots?.[entry.snapshot], current);
    const missing = incompleteIndex(state.snapshots?.[entry.snapshot]);
    return {
      ...entry, input: entry.input.slice(0, INPUT_INDEX_LIMIT), result: entry.result.slice(0, RESULT_INDEX_LIMIT),
      snapshot_incomplete_paths: missing.paths,
      snapshot_incomplete_paths_truncated: missing.truncated,
      changes_during: entry.changes_during?.slice(0, CHANGE_INDEX_LIMIT) ?? null,
      changes_during_incomplete: entry.changes_during_incomplete
        || entry.changes_during?.length > CHANGE_INDEX_LIMIT,
      details_in_history: entry.input.length > INPUT_INDEX_LIMIT || entry.result.length > RESULT_INDEX_LIMIT,
      changes_since: changes?.slice(0, CHANGE_INDEX_LIMIT) ?? null,
      changes_since_incomplete: changes?.length > CHANGE_INDEX_LIMIT || incompletePaths(current).length > 0
        || incompletePaths(state.snapshots?.[entry.snapshot]).length > 0,
    };
  });
  const operation = Object.fromEntries(Object.entries(event)
    .filter(([name]) => !["transcript_path", "agent_transcript_path"].includes(name)));
  if (operation.tool_input) operation.tool_input = redactValue(operation.tool_input, { keys: true });
  const missing = incompleteIndex(current);
  const request = {
    event: operation, history_file: path,
    state: {
      skills: context.skills, events: entries,
      inflight: Object.entries(state.inflight ?? {}).map(([tool_use_id, entry]) => ({ tool_use_id, ...entry })),
      requests: state.requests?.slice(-REQUEST_INDEX_LIMIT)
        .map((entry) => ({ ...entry, prompt: entry.prompt.slice(0, PROMPT_INDEX_LIMIT) })),
      history_incomplete: state.events.length > EVENT_INDEX_LIMIT
        || state.requests?.some((entry) => entry.prompt.length > PROMPT_INDEX_LIMIT)
        || state.requests?.length > REQUEST_INDEX_LIMIT,
    },
    snapshot: current ? { root: current.root, id: hash(JSON.stringify(current)), incomplete_paths: missing.paths,
      incomplete_paths_truncated: missing.truncated } : null,
  };
  const serialize = () => JSON.stringify(redactValue(request));
  let text = serialize();
  while (Buffer.byteLength(text) > REQUEST_LIMIT_BYTES && request.state.events.length > 1) {
    request.state.events.shift();
    request.state.history_incomplete = true;
    text = serialize();
  }
  if (Buffer.byteLength(text) > REQUEST_LIMIT_BYTES) throw new Error("Review request exceeds context limit");
  return text;
}

let output = {};
let lock;
let acquired = false;
let failureTicket;
function stateDirectory() {
  const directory = process.env.EC_HOOK_STATE_DIR
    ?? join(tmpdir(), `everything-codex-hooks-${process.getuid()}`);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o700) {
    const error = new Error("Unsafe state directory");
    error.code = "UNSAFE_STATE_DIR";
    throw error;
  }
  return directory;
}
try {
  const directory = stateDirectory();
  const actor = event.agent_id ?? "main";
  const key = hash(JSON.stringify([process.argv[2], event.session_id]));
  failureTicket = join(directory, `${key}.${hash(actor)}.report.json`);
  const ticket = existsSync(failureTicket) ? JSON.parse(readFileSync(failureTicket, "utf8")) : null;
  const validTicket = ticket?.text === failedReport && ticket.instruction === reportInstruction(failedReport);
  const readOnly = event.hook_event_name === "PreToolUse" && ["Read", "Grep", "Glob", "Skill"].includes(event.tool_name);
  if (validTicket
    && ["Stop", "SubagentStop"].includes(event.hook_event_name)
    && event.stop_hook_active && event.last_assistant_message?.trim() === ticket.text) {
    process.stdout.write("{}\n");
    process.exit(0);
  }
  if (validTicket && !readOnly
    && ["Stop", "SubagentStop", "PreToolUse", "PreSkillShellCommand"].includes(event.hook_event_name)) {
    process.stdout.write(`${JSON.stringify(deny(reportInstruction(failedReport)))}\n`);
    process.exit(0);
  }
  const path = join(directory, `${key}.json`);
  const spool = join(directory, `${key}.events`);
  if (["PostToolUse", "PostToolUseFailure"].includes(event.hook_event_name)) {
    mkdirSync(spool, { recursive: true, mode: 0o700 });
    const id = randomUUID();
    const previous = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : null;
    const started = previous?.snapshots?.[previous?.inflight?.[event.tool_use_id]?.snapshot] ?? null;
    const finished = snapshot(event.cwd);
    const entry = {
      id, actor, tool_use_id: event.tool_use_id, turn_id: event.turn_id, cwd: event.cwd,
      event: event.hook_event_name, tool: event.tool_name,
      input: evidenceText(event.tool_input), result: evidenceText(event.tool_response ?? event.error),
      snapshot: finished, start_observed: started !== null && !incompletePaths(started).length,
      changes_during: changedFiles(started, finished),
      changes_during_incomplete: incompletePaths(started).length > 0 || incompletePaths(finished).length > 0,
    };
    const target = join(spool, `${Date.now()}-${id}.json`);
    writeFileSync(`${target}.tmp`, JSON.stringify(entry), { mode: 0o600 });
    renameSync(`${target}.tmp`, target);
    process.stdout.write("{}\n");
    process.exit(0);
  }
  lock = `${path}.lock`;
  mkdirSync(lock);
  acquired = true;
  const state = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : { contexts: {}, events: [] };
  state.contexts ??= {};
  state.events ??= [];
  const context = state.contexts[actor] ??= { skills: {} };
  context.skills ??= {};
  const consumed = existsSync(spool) ? readdirSync(spool).filter((name) => name.endsWith(".json")).sort() : [];
  for (const name of consumed) {
    const entry = JSON.parse(readFileSync(join(spool, name), "utf8"));
    entry.snapshot = rememberSnapshot(state, entry.snapshot);
    if (!state.events.some((existing) => existing.id === entry.id)) state.events.push(entry);
    if (state.inflight) delete state.inflight[entry.tool_use_id];
  }
  let delivered = false;
  let approvedSnapshot;
  if (["SessionStart", "UserPromptSubmit", "SubagentStart"].includes(event.hook_event_name)) {
    if (event.hook_event_name !== "UserPromptSubmit") context.skills = {};
    if (event.prompt && event.prompt !== context.stopReason) {
      state.requests ??= [];
      state.requests.push({ id: randomUUID(), actor, cwd: event.cwd, prompt: redact(event.prompt), after_event: state.events.length });
      delete context.stopFingerprint;
      delete context.reportText;
      context.stopAttempts = 0;
    }
    output = { hookSpecificOutput: {
      hookEventName: event.hook_event_name,
      additionalContext: "工程検査 hooks が有効です。コード変更は1つの振る舞いずつ進めてください。"
        + "必要な skill 本文は編集前・完了前の検査で提供されます。"
        + "影響調査、期待する理由での RED、GREEN、REFACTOR の点検、利用経路での検証を飛ばさないでください。"
        + "Web UI は設計と実画面・操作の検証も必要です。検査の拒否理由にある不足を補って再試行してください。"
        + `検証の終了コードは ${runnerCommand} -- 実行ファイル 引数... で記録してください。`
        + "謝罪や完了宣言は実行した証拠になりません。",
    } };
  }
  const reporting = Boolean(context.reportText) && !readOnly
    && ["PreToolUse", "Stop", "SubagentStop", "PreSkillShellCommand"].includes(event.hook_event_name);
  if (reporting) {
    output = ["Stop", "SubagentStop"].includes(event.hook_event_name)
      && event.last_assistant_message?.trim() === context.reportText ? {} : deny(reportInstruction(context.reportText));
  }
  if (["PreToolUse", "Stop", "SubagentStop", "PreSkillShellCommand"].includes(event.hook_event_name) && !readOnly && !reporting) {
    const [command, ...args] = process.env.EC_HOOK_REVIEW_COMMAND
      ? JSON.parse(process.env.EC_HOOK_REVIEW_COMMAND)
      : [process.execPath, join(root, "hooks/review.mjs"), process.argv[2]];
    const before = snapshot(event.cwd);
    approvedSnapshot = before;
    if (incompleteIndex(before).truncated) rememberSnapshot(state, before);
    saveState(path, state);
    const result = spawnSync(command, args, {
      input: reviewRequest(event, state, context, before, path),
      encoding: "utf8", timeout: 150000, cwd: event.cwd, maxBuffer: 1024 * 1024,
    });
    if (result.error || result.status !== 0) throw new Error("検査担当を実行できませんでした。");
    const verdict = redactValue(JSON.parse(result.stdout));
    if (typeof verdict.allow !== "boolean" || typeof verdict.reason !== "string"
      || !verdict.reason.trim() || !Array.isArray(verdict.required_skills) || !Array.isArray(verdict.evidence_ids)
      || !verdict.required_skills.every((name) => typeof name === "string")
      || !verdict.evidence_ids.every((id) => typeof id === "string")
      || Object.keys(verdict).some((name) => !["allow", "reason", "required_skills", "evidence_ids"].includes(name))) {
      throw new Error("検査担当の応答が不正です。");
    }
    for (const skill of verdict.required_skills) {
      if (!/^[a-z]+(?:-[a-z]+)*$/.test(skill)
        || !existsSync(join(root, "skills", skill, "SKILL.md"))) throw new Error("Unknown required skill");
    }
    if (verdict.evidence_ids.some((id) => !state.events.some((entry) => entry.id === id))) {
      output = deny("検査担当が挙げた証拠は実行履歴にありません。自己申告では通せません。");
    }
    if (verdict.allow && editsExistingCode(event) && !verdict.evidence_ids.length) {
      output = deny("既存コードの編集には観測した証拠の引用が必要です。調査と検証の記録を確認してください。");
    }
    if (!verdict.allow) output = deny(verdict.reason);
    if (JSON.stringify(snapshot(event.cwd)) !== JSON.stringify(before)) {
      output = deny("検査中にファイルが変わりました。最新の状態で再試行してください。");
    }
    context.pendingSkills = [...new Set([...(context.pendingSkills ?? []), ...verdict.required_skills])];
    for (const skill of [...context.pendingSkills]) {
      if (!/^[a-z]+(?:-[a-z]+)*$/.test(skill)) throw new Error("不正な skill 名です。");
      const content = readFileSync(join(root, "skills", skill, "SKILL.md"), "utf8");
      const digest = hash(content);
      if (context.skills[skill] === digest) {
        context.pendingSkills = context.pendingSkills.filter((name) => name !== skill);
        continue;
      }
      delivered = true;
      if (["Stop", "SubagentStop"].includes(event.hook_event_name) && process.argv[2] === "codex") {
        const progress = context.skills[skill];
        const offset = progress?.hash === digest ? progress.offset : 0;
        const chunk = content.slice(offset, offset + 2500);
        output = deny(`必要な skill 本文 (${skill}) を確認してから続けてください。\n${chunk}`);
        context.skills[skill] = offset + chunk.length === content.length
          ? digest : { hash: digest, offset: offset + chunk.length };
        break;
      }
      output = deny("必要な skill 本文を渡しました。手順を確認してから再試行してください。");
      output.hookSpecificOutput = {
        ...output.hookSpecificOutput, hookEventName: event.hook_event_name, additionalContext: content,
      };
      context.skills[skill] = digest;
      break;
    }
    if (["Stop", "SubagentStop"].includes(event.hook_event_name) && output.decision === "block" && !delivered) {
      const current = hash(JSON.stringify(snapshot(event.cwd)));
      context.stopAttempts = context.stopSnapshot === current ? (context.stopAttempts ?? 0) + 1 : 1;
      const fingerprint = hash(JSON.stringify([current, output.reason, verdict.evidence_ids]));
      if ((event.stop_hook_active && context.stopFingerprint === fingerprint) || context.stopAttempts >= 6) {
        context.reportText = incompleteReport;
        output = deny(reportInstruction(incompleteReport));
      } else {
        context.stopFingerprint = fingerprint;
        context.stopReason = output.reason;
        context.stopSnapshot = current;
      }
    }
    if (["Stop", "SubagentStop"].includes(event.hook_event_name) && output.decision === "block") {
      context.stopReason = output.reason;
    }
  }
  if (!Object.keys(output).length && event.hook_event_name === "PreToolUse" && event.tool_use_id) {
    state.inflight ??= {};
    state.inflight[event.tool_use_id] = {
      snapshot: rememberSnapshot(state, readOnly ? snapshot(event.cwd) : approvedSnapshot), actor, cwd: event.cwd,
      tool: event.tool_name, input: evidenceText(event.tool_input).slice(0, INPUT_INDEX_LIMIT),
    };
  }
  saveState(path, state);
  if (ticket && event.hook_event_name === "UserPromptSubmit" && !event.prompt?.includes(ticket.instruction)) {
    rmSync(failureTicket);
  }
  for (const name of consumed) rmSync(join(spool, name));
} catch (error) {
  output = deny("検査に失敗しました。準備と実行結果を確認できるまで拒否します。");
  if (error.code === "UNSAFE_STATE_DIR") {
    output = deny("記録の保存先が本人所有の 0700 のディレクトリではありません。所有権と権限を確認してください。");
  } else if (!acquired && lock && error.code === "EEXIST") {
    output = deny("同じセッションの検査ロックが使用中です。実行中の検査の終了後に再試行してください。ロックが残る場合は運用手順を確認してください。");
  } else if (["Stop", "SubagentStop"].includes(event.hook_event_name)) {
    if (failureTicket) {
      try {
        writeFileSync(failureTicket, JSON.stringify({ text: failedReport, instruction: reportInstruction(failedReport) }), { mode: 0o600 });
      } catch {
        // Codex 0.172.0 can run the action after a hook crashes; retain the explicit denial.
      }
    }
    output = deny(reportInstruction(failedReport));
  }
} finally {
  if (acquired) rmSync(lock, { recursive: true });
}
process.stdout.write(`${JSON.stringify(output)}\n`);
