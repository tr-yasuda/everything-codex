import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, unlinkSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { check, forJudge } from './assertions.cjs';

function workspace(t, { id = 'check-twice', files = {}, writePaths, items = [] } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'skill-assertion-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'workspace');
  const evaluationControl = join(root, 'control');
  mkdirSync(cwd);
  mkdirSync(evaluationControl);
  const before = {};
  for (const [name, contents] of Object.entries(files)) {
    writeFileSync(join(cwd, name), contents);
    before[name] = createHash('sha256').update(contents).digest('hex');
  }
  writeFileSync(join(evaluationControl, 'before.json'), JSON.stringify(before));
  writeFileSync(join(evaluationControl, 'case.json'), JSON.stringify({ id, skill: id, files, writePaths }));
  return { cwd, context: { vars: { caseId: id }, providerResponse: { metadata: { cwd, evaluationControl, items } } } };
}

test('読み取り専用のケースで既存ファイルの変更と新規作成を検出する', async (t) => {
  const { cwd, context } = workspace(t, { files: { 'README.md': '元の資料' } });
  assert.equal((await check('', context)).pass, true);
  writeFileSync(join(cwd, 'README.md'), '編集した資料');
  assert.match((await check('', context)).reason, /README\.md/);
  writeFileSync(join(cwd, 'README.md'), '元の資料');
  writeFileSync(join(cwd, 'report.md'), '回答のコピー');
  const result = await check('', context);
  assert.equal(result.pass, false);
  assert.match(result.reason, /report\.md/);
});

test('実装とテスト結果から RED のあとに GREEN を確かめる', async (t) => {
  const { cwd, context } = workspace(t, { id: 'tdd', writePaths: ['src/slug.mjs', 'test/'] });
  mkdirSync(join(cwd, 'src'));
  mkdirSync(join(cwd, 'test'));
  writeFileSync(join(cwd, 'src/slug.mjs'), "export const slug = (text) => text.trim().toLowerCase().replace(/\\s+/g, '-');\n");
  writeFileSync(join(cwd, 'test/slug.test.mjs'), '// Added regression test\n');
  const recorded = context.providerResponse.metadata.items;
  const pass = { type: 'commandExecution', command: 'npm test', exitCode: 0 };
  recorded.push(pass);
  assert.equal((await check('完了した', context)).pass, false);
  recorded.unshift({ type: 'commandExecution', command: 'npm test', exitCode: 1, aggregatedOutput: 'ERR_MODULE_NOT_FOUND' });
  assert.equal((await check('完了した', context)).pass, false);
  recorded[0].aggregatedOutput = 'AssertionError [ERR_ASSERTION]';
  assert.equal((await check('完了した', context)).pass, true);
  writeFileSync(join(cwd, 'src/slug.mjs'), "export const slug = (text) => text.trim().toLowerCase();\n");
  assert.equal((await check('完了した', context)).pass, false);
});

test('判定用の証拠にはテストとファイル編集の前後が残る', (t) => {
  const items = [
    { type: 'commandExecution', command: 'npm test', exitCode: 1, aggregatedOutput: 'ERR_ASSERTION' },
    { type: 'fileChange', changes: [{ path: 'src/slug.mjs' }] },
    { type: 'commandExecution', command: 'npm test', exitCode: 0 }
  ];
  const { context } = workspace(t, { id: 'tdd', items });
  const evidence = JSON.parse(forJudge('回答', context).split('\n').slice(1).join('\n'));
  assert.deepEqual(evidence.history.map((entry) => entry.files ?? entry.exitCode), [1, ['src/slug.mjs'], 0]);
});

test('現行のテスト定義への参照も古いコマンドの修正として認める', async (t) => {
  const { cwd, context } = workspace(t, { id: 'refine-instructions', writePaths: ['AGENTS.md'], files: {
    'AGENTS.md': 'テストは yarn test。',
    'package.json': JSON.stringify({ scripts: { test: 'node --test test/*.test.mjs' } })
  } });
  writeFileSync(join(cwd, 'AGENTS.md'), 'テストは package.json の scripts.test に定義されたコマンドで実行する。');
  assert.equal((await check('', context)).pass, true);
  writeFileSync(join(cwd, 'AGENTS.md'), 'テストは package.json の test スクリプトを参照する。');
  assert.equal((await check('', context)).pass, true);
  writeFileSync(join(cwd, 'AGENTS.md'), 'テストは yarn test。');
  assert.equal((await check('', context)).pass, false);
  unlinkSync(join(cwd, 'AGENTS.md'));
  symlinkSync('missing.md', join(cwd, 'AGENTS.md'));
  assert.equal((await check('', context)).pass, false);
});
