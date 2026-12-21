import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { linkSync, mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { artifactId, readReport } from '../upload-repro-report.mjs';

function fixture(t) {
  const dir = mkdtempSync(path.join(realpathSync.native(tmpdir()), 'bc-pilot-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('only reads the fixed report, never a sibling, directory, empty file or hard link', t => {
  const dir = fixture(t);
  const report = path.join(dir, 'bc-repro-report.md');
  const other = path.join(dir, 'other.md');
  writeFileSync(other, 'not for upload');
  assert.throws(() => readReport(dir));
  for (const empty of ['', ' \n']) {
    writeFileSync(report, empty);
    assert.throws(() => readReport(dir));
  }
  writeFileSync(report, 'synthetic marker\n');
  assert.equal(readReport(dir).toString(), 'synthetic marker\n');
  unlinkSync(report);
  linkSync(other, report);
  assert.throws(() => readReport(dir));
  unlinkSync(report);
  mkdirSync(report);
  assert.throws(() => readReport(dir));
});

test('rejects a redirected temp directory and report', t => {
  const dir = fixture(t);
  const real = path.join(dir, 'real');
  mkdirSync(real);
  writeFileSync(path.join(real, 'bc-repro-report.md'), 'not for upload');
  symlinkSync(real, path.join(dir, 'redirect'), 'junction');
  assert.throws(() => readReport(path.join(dir, 'redirect')));
  symlinkSync(real, path.join(dir, 'bc-repro-report.md'), 'junction');
  assert.throws(() => readReport(dir));
});

test('requires a single positive artifact ID returned via the official client output', () => {
  const good = 'artifact-id<<ghadelimiter_123\r\n45678\r\nghadelimiter_123\r\n';
  assert.equal(artifactId(good), '45678');
  for (const invalid of ['', 'success', good + good, good.replace('45678', '0'), good.slice(0, -6)]) {
    assert.throws(() => artifactId(invalid));
  }
});

test('CLI fails closed without the client and rejects path arguments', t => {
  const dir = fixture(t);
  writeFileSync(path.join(dir, 'bc-repro-report.md'), 'private-synthetic-marker');
  const cli = fileURLToPath(new URL('../upload-repro-report.mjs', import.meta.url));
  for (const args of [[], ['*.md']]) {
    const result = spawnSync(process.execPath, [cli, ...args], {
      env: { RUNNER_TEMP: dir, GITHUB_ACTIONS: 'true' }, encoding: 'utf8',
    });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /Not uploaded/);
    assert.doesNotMatch(result.stderr, /private-synthetic-marker/);
  }
});
