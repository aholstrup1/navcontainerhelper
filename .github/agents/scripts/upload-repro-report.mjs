import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  closeSync, fstatSync, lstatSync, mkdtempSync, openSync, readFileSync,
  realpathSync, rmdirSync, unlinkSync, writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const reportName = 'bc-repro-report.md';
// actions/upload-artifact v7.0.2, dist/upload/index.js (including @actions/artifact).
const bundleHash = 'c0e58b240360573e6d6c82ea1bb22deff4f85883e00211a52bd27822c3a22617';

export function readReport(root) {
  if (!root || !path.isAbsolute(root) || root.startsWith('\\\\') ||
      path.relative(path.resolve(root), realpathSync.native(root)) !== '') {
    throw new Error('Expected an absolute, non-redirected runner temp directory.');
  }
  for (let dir = path.resolve(root); ; dir = path.dirname(dir)) {
    if (lstatSync(dir).isSymbolicLink()) throw new Error('Linked runner temp directory.');
    if (dir === path.dirname(dir)) break;
  }
  const file = path.join(root, reportName);
  const entry = lstatSync(file, { bigint: true });
  if (!entry.isFile() || entry.nlink !== 1n) throw new Error('Expected an unlinked regular report file.');
  const fd = openSync(file, 'r');
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (stat.dev !== entry.dev || stat.ino !== entry.ino || stat.nlink !== 1n ||
        stat.size === 0n || stat.size > 1048576n) throw new Error('Invalid report identity or size.');
    const bytes = readFileSync(fd);
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    if (BigInt(bytes.length) !== stat.size || !text.trim() || text.includes('\0')) {
      throw new Error('Expected a complete, nonempty UTF-8 report.');
    }
    return bytes;
  } finally { closeSync(fd); }
}

export function artifactId(output) {
  // @actions/core writes multiline outputs using a unique delimiter.
  const matches = [...output.matchAll(/^artifact-id<<([^\r\n]+)\r?\n([1-9]\d*)\r?\n\1\r?$/gm)];
  if (matches.length !== 1) throw new Error('No confirmed artifact ID.');
  return matches[0][2];
}

function upload() {
  if (process.argv.length !== 2 || process.env.GITHUB_ACTIONS !== 'true') {
    throw new Error('This command takes no arguments and requires GitHub Actions.');
  }
  const root = process.env.RUNNER_TEMP;
  const bytes = readReport(root);
  const bundle = readFileSync(path.join(root, 'bc-repro-upload-v7.0.2.mjs'));
  if (createHash('sha256').update(bundle).digest('hex') !== bundleHash) {
    throw new Error('Pinned artifact client unavailable.');
  }
  const stage = mkdtempSync(path.join(root, 'bc-report-upload-'));
  const output = path.join(stage, 'outputs');
  const client = path.join(stage, 'client.mjs');
  try {
    writeFileSync(path.join(stage, reportName), bytes, { flag: 'wx' });
    writeFileSync(client, bundle, { flag: 'wx' });
    writeFileSync(output, '', { flag: 'wx' });
    Object.assign(process.env, {
      GITHUB_OUTPUT: output, INPUT_NAME: 'bc-repro-report', INPUT_PATH: reportName,
      INPUT_ARCHIVE: 'true', INPUT_OVERWRITE: 'false', 'INPUT_INCLUDE-HIDDEN-FILES': 'false',
      'INPUT_IF-NO-FILES-FOUND': 'error', 'INPUT_RETENTION-DAYS': '1', 'INPUT_COMPRESSION-LEVEL': '6',
    });
    execFileSync(process.execPath, [client], { cwd: stage, stdio: 'ignore', timeout: 60000 });
    return artifactId(readFileSync(output, 'utf8'));
  } finally {
    for (const file of [output, client, path.join(stage, reportName)]) {
      try { unlinkSync(file); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    }
    rmdirSync(stage);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try { console.log(`Uploaded bc-repro-report; artifact ID: ${upload()}`); }
  catch { console.error('Not uploaded: report or client unavailable, upload denied/failed, or no confirmed artifact ID. Do not retry automatically.'); process.exitCode = 1; }
}
