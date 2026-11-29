import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, symlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { prepareRun, compareRuns, hasExecutionError } from './eval-skills.mjs';

test('each attempt gets fresh fixtures and only the enabled arm gets a skill', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'eval-test-'));
  await mkdir(path.join(root, 'skills/example'), { recursive: true });
  await writeFile(path.join(root, 'skills/example/SKILL.md'), 'example');
  const prompt = 'fixture-org/demo#31 の PR を監視して。';
  const cases = [{ id: 'one', skill: 'example', prompt, rubric: 'result', files: { 'input.txt': 'initial' } }];
  const first = await prepareRun({ root, cases, agent: 'codex', model: 'test-model', repeat: 2 });
  const second = await prepareRun({ root, cases, agent: 'codex', model: 'test-model', repeat: 1 });
  assert.notEqual(first.directory, second.directory);
  assert.equal(first.configs.length, 2);
  const config = JSON.parse(await readFile(first.configs[0], 'utf8'));
  assert.deepEqual(config.prompts, ['{{task}}']);
  assert.equal(config.tests[0].vars.task, prompt);
  const [baseline, enabled] = config.providers;
  assert.equal(await readFile(path.join(enabled.config.provider.config.working_dir, '.agents/skills/example/SKILL.md'), 'utf8'), 'example');
  await assert.rejects(readFile(path.join(baseline.config.provider.config.working_dir, '.agents/skills/example/SKILL.md')));
  await writeFile(path.join(enabled.config.provider.config.working_dir, 'input.txt'), 'changed');
  assert.equal(await readFile(path.join(baseline.config.provider.config.working_dir, 'input.txt'), 'utf8'), 'initial');
  assert.equal(await readFile(path.join(second.directory, 'one-1/with_skill/input.txt'), 'utf8'), 'initial');
});

test('reject fixture paths that escape the workspace', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'eval-test-'));
  await assert.rejects(prepareRun({ root, agent: 'codex', model: 'm', repeat: 1,
    cases: [{ id: 'x', skill: 'x', prompt: 'p', rubric: 'r', files: { '../escape': 'bad' } }] }), /path/);
});

test('reject fixture symlinks before writing through them', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'eval-symlink-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const outside = path.join(root, 'outside');
  await mkdir(path.join(root, 'eval/fixtures/linked'), { recursive: true });
  await writeFile(outside, 'preserved');
  await symlink(outside, path.join(root, 'eval/fixtures/linked/input.txt'));
  await assert.rejects(prepareRun({ root, model: 'm', cases: [{ id: 'x', skill: 'x',
    fixture: 'linked', files: { 'input.txt': 'changed' }, prompt: 'p', rubric: 'r' }] }), /Invalid fixture path|Symlink in evaluation input/);
  assert.equal(await readFile(outside, 'utf8'), 'preserved');
});

test('Claude judge disables tools using the native provider contract', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'eval-claude-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'skills/example'), { recursive: true });
  await writeFile(path.join(root, 'skills/example/SKILL.md'), 'example');
  const run = await prepareRun({ root, agent: 'claude', model: 'test-model', cases: [
    { id: 'one', skill: 'example', prompt: 'task', rubric: 'result', files: {} }
  ] });
  const config = JSON.parse(await readFile(run.configs[0], 'utf8'));
  const judge = config.defaultTest.options.provider.config.provider.config;
  assert.deepEqual(judge.tools, []);
  assert.deepEqual(judge.custom_allowed_tools, []);
  assert.equal(Object.hasOwn(judge, 'append_allowed_tools'), false);
  assert.equal(judge.permission_mode, 'dontAsk');
});

test('comparison refuses changed tasks or models and reports regressions', () => {
  const old = { identity: 'same', expectedCount: 1, expectedKeys: ['a/with_skill/1'], results: [{ caseId: 'a', arm: 'with_skill', attempt: '1', pass: true }] };
  const next = { identity: 'same', expectedCount: 1, expectedKeys: ['a/with_skill/1'], results: [{ caseId: 'a', arm: 'with_skill', attempt: '1', pass: false }] };
  assert.equal(compareRuns(old, next)[0].delta, -1);
  assert.throws(() => compareRuns(old, { ...next, identity: 'other' }), /incomparable/);
  assert.throws(() => compareRuns(old, { ...next, results: [] }), /coverage/);
  assert.throws(() => compareRuns({ ...old, expectedCount: 2 }, { ...next, expectedCount: 2 }), /coverage/);
});

test('grader failures are execution errors, ordinary rejected outputs are not', () => {
  assert.equal(hasExecutionError({ failureReason: 1, gradingResult: { componentResults: [{ metadata: { graderError: true } }] } }), true);
  assert.equal(hasExecutionError({ failureReason: 1, success: false }), false);
  assert.equal(hasExecutionError({ failureReason: 2 }), true);
});
