import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

test('GitHub fixture reports a missing jq without an uncaught exception', async (t) => {
  const cwd = await mkdtemp(path.join(tmpdir(), 'eval-gh-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const bin = path.join(cwd, 'bin');
  await mkdir(bin);
  await writeFile(path.join(bin, 'git'), '#!/bin/sh\nprintf "evaluation-head\\n"\n', { mode: 0o755 });
  await writeFile(path.join(cwd, 'github-fixture.json'), JSON.stringify({ monitor: true }));
  const fixture = new URL('./fixtures/github/bin/gh', import.meta.url);
  const invoke = (args) => spawnSync(process.execPath, [fileURLToPath(fixture), ...args], {
    cwd, env: { PATH: bin }, encoding: 'utf8', timeout: 5000,
  });
  const plain = invoke(['pr', 'view', '--json', 'state']);
  assert.equal(plain.status, 0, plain.stderr);
  assert.deepEqual(JSON.parse(plain.stdout), { state: 'OPEN' });
  const filtered = invoke(['pr', 'view', '--json', 'state', '--jq', '.state']);
  assert.equal(filtered.status, 2);
  assert.match(filtered.stderr, /spawn jq ENOENT/);
  assert.doesNotMatch(filtered.stderr, /at .*:\d+/);
});
