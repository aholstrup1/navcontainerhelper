const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { decode, format, intake, publish, disposition } = require('../issue-repro.cjs');

const report = { verdict: 'reproduced', summary: 'One path produced two warnings.',
  execution: 'host-operation', runtimeEvidence: 'The real file copy helper was called with a temporary path.',
  operationReached: true, fixReady: true, observation: 'One missing path yielded two warnings.',
  correction: 'Keep a single path intact in the copy helper.', assertion: 'Expect one warning containing the entire path.',
  findings: 'The helper emitted **two warnings** for one missing path; the existing-file control copied normally.\n\nReplay with `demo, app.app`. Assert one warning preserves the entire path. This did not test the pipeline.\n\n## Assumptions\n\nNone' };
const encode = r => Buffer.from(JSON.stringify(r)).toString('base64');
const context = { repo: { owner: 'aholstrup1', repo: 'navcontainerhelper' }, payload: { issue: { number: 5 }, label: { name: 'repro:request' } } };

test('a replaced runtime boundary cannot earn a tested outcome; a scoped blocker retains its evidence', () => {
  for (const execution of ['not-run','stubbed-boundary']) {
    assert.equal(decode(encode({...report,execution}), '', 'success').verdict,'unavailable');
    const r=decode(encode({...report,execution,verdict:'blocked',operationReached:false,fixReady:false,correction:'',assertion:''}), '', 'success');
    assert.equal(disposition(r).label,'repro:blocked');
  }
  assert.equal(decode(encode({...report,execution:'live-boundary',runtimeEvidence:'Real export created a package at the requested destination.'}), '', 'success').verdict,'reproduced');
});

test('only an observed elapsed deadline is reported as such, never as a tested verdict', () => {
  const killed = decode(encode(report), 'deadline', 'failure');
  assert.equal(killed.verdict, 'unavailable');
  assert.match(killed.summary, /60-minute deadline/);
  assert.match(killed.findings, /unknown/);
  assert.equal(decode('', '', 'failure').reason, 'setup');
});

test('only complete reports yield a verdict; failing or rejected reports do not infer execution status', () => {
  for (const [verdict, fixReady, expected] of [['reproduced',true,'approved'],['reproduced',false,'blocked'],['no-repro',false,'rejected'],['blocked',false,'blocked']]) {
    const r = decode(encode({ ...report, verdict, fixReady, operationReached: verdict !== 'blocked',
      correction: fixReady ? report.correction : '', assertion: fixReady ? report.assertion : '' }), '', 'success');
    assert.equal(r.verdict, verdict);
    assert.equal(disposition(r).label, `repro:${expected}`);
    if (verdict === 'reproduced' && !fixReady) assert.equal(disposition(r).title, 'Issue reproduced; not fix-ready');
    assert.ok(format(r).body.endsWith(report.findings));
  }
  for (const [data, reason, result] of [
    ['', 'auth', 'success'], [encode(report), '', 'failure'], ['invalid', '', 'success'],
    [encode({ ...report, findings: '' }), '', 'success'], [encode({ ...report, findings: 'token=synthetic' }), '', 'success'],
    [encode({ ...report, summary: 'See other/repository#11' }), '', 'success'],
    ...[{fixReady:'true'}, { assertion:'' }, { observation:'' }, { correction:'None' },
      { verdict:'no-repro', operationReached:false }, { verdict:'blocked', operationReached:true }].map(p => [encode({...report, ...p}), '', 'success']),
  ]) {
    const r = decode(data, reason, result);
    assert.equal(r.verdict, 'unavailable');
    assert.equal(disposition(r).label, undefined);
    assert.match(r.findings, /unknown/);
  }
  assert.equal(decode('', 'unsafe', 'success').verdict, 'blocked');
});

test('accepts a complete JSON envelope and CRLF details, rejects mixed output and unsafe fields without echoing them', () => {
  const raw = s => Buffer.from(s).toString('base64');
  const fenced = '```json\r\n' + JSON.stringify({ ...report, findings: report.findings.replaceAll('\n', '\r\n') }) + '\r\n```';
  assert.equal(decode(raw(fenced), '', 'success').findings, report.findings);
  for (const [encoded, expected] of [
    [raw('progress\n' + fenced), 'unexpected outer format'],
    [raw(JSON.stringify(report) + '\n' + JSON.stringify(report)), 'complete JSON report'],
    [encode({ ...report, findings: [] }), 'findings field was missing, empty, or not text'],
    [encode({ ...report, summary: '`synthetic`' }), 'plain-text paragraph'],
    [encode({ ...report, findings: 'C:\\private-synthetic\\file' }), 'findings field failed the publication safety check'],
    [encode({ ...report, findings: 'Some notes.' }), 'Assumptions section'],
    [encode({ ...report, findings: report.findings + '\n## More\n\nText.' }), 'Assumptions section'],
    [encode({ ...report, findings: '[external](//example.org)' }), 'unsafe link'],
    [encode({ ...report, findings: '<a href="unsafe">Link</a>' }), 'unsafe link'],
    [encode({ ...report, findings: 'A'.repeat(18001) }), 'length limit'],
    [encode({ ...report, ignored: 'unexpected' }), 'required object or verdict'],
  ]) {
    const r = decode(encoded, '', 'success');
    assert.equal(r.verdict, 'unavailable');
    assert.ok(r.summary.includes(expected));
    assert.doesNotMatch(format(r).body, /private-synthetic|`synthetic`/);
  }
});

test('preserves a fenced replay and safely renders placeholder punctuation in surrounding prose', () => {
  const findings = 'Use the <fixture> below.\n\n```powershell\nGet-Item $files[0]\n```\n\n## Assumptions\n\nNone';
  const r = decode(encode({ ...report, findings }), '', 'success');
  assert.equal(r.verdict, 'reproduced');
  assert.ok(format(r).body.includes('&#60;fixture&#62;'));
  assert.ok(format(r).body.includes('```powershell\nGet-Item $files[0]\n```'));
});

test('workflow collects only a fresh validated findings file, irrespective of CLI console content', t => {
  const { run } = require('../run-issue-repro.cjs');
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'file-handoff-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { RUNNER_TEMP: root, GITHUB_OUTPUT: 'not-for-child', GITHUB_TOKEN: 'synthetic-only-token' };
  fs.writeFileSync(path.join(root, 'findings.json'), JSON.stringify(report));
  function trial(write, status = 0) {
    fs.writeFileSync(path.join(root, 'repro-input.json'), '{}');
    return run('fixtureCLI', env, (_exe, args, options) => {
      const dir = args[args.indexOf('--add-dir') + 1];
      const file = path.join(dir, 'findings.json');
      assert.equal(fs.existsSync(file), false);
      assert.ok(args.includes(`--allow-tool=write(${file})`));
      assert.equal(options.stdio, 'ignore');
      assert.equal(options.env.GITHUB_OUTPUT, undefined);
      write(file);
      return { status, stdout: 'progress\n' + JSON.stringify(report), stderr: 'unpublishable diagnostics' };
    });
  }
  assert.deepEqual(trial(file => fs.writeFileSync(file, JSON.stringify(report))), { report: encode(report) });
  assert.deepEqual(trial(() => {}), { reason: 'missing' });
  assert.deepEqual(trial(file => fs.writeFileSync(file, '{"verdict":')), { reason: 'json' });
  assert.deepEqual(trial(file => fs.linkSync(path.join(root, 'findings.json'), file)), { reason: 'file' });
  assert.deepEqual(trial(file => fs.writeFileSync(file, JSON.stringify(report)), 1), { reason: 'cli' });
  assert.deepEqual(trial(file => fs.writeFileSync(file, JSON.stringify({ ...report, summary: env.GITHUB_TOKEN }))), { reason: 'safety' });
});

test('unsafe issue content never advances to the agent', async () => {
  const outputs = {};
  const github = { rest: { issues: { get: async () => ({ data: { title: 'Security vulnerability', body: '', labels: [context.payload.label] } }) } },
    paginate: { iterator: async function* () { yield { data: [] }; } } };
  await intake({ github, context, core: { setOutput(k, v) { outputs[k] = v; } } });
  assert.deepEqual(outputs, { reason: 'unsafe' });
});

test('intake preserves issue text as data and filters only marked workflow-bot followups', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'issue-repro-test-'));
  const old = process.env.RUNNER_TEMP;
  process.env.RUNNER_TEMP = tmp;
  t.after(() => {
    if (old === undefined) delete process.env.RUNNER_TEMP; else process.env.RUNNER_TEMP = old;
    fs.unlinkSync(path.join(tmp, 'repro-input.json'));
    fs.rmdirSync(tmp);
  });
  const marked = '<!-- fork-request-repro:v1 -->\nprevious verdict';
  const issue = { title: 'Comma in a filename', body: 'Literal $($env:example) text.', labels: [context.payload.label] };
  const github = { rest: { issues: { get: async () => ({ data: issue }) } }, paginate: { iterator: async function* () {
    yield { data: [{ body: marked, user: { login: 'github-actions[bot]' } }] };
    yield { data: [{ body: marked, user: { login: 'reporter' } }, { body: 'Second observation.' }] };
  } } };
  const outputs = {};
  await intake({ github, context, core: { setOutput(k, v) { outputs[k] = v; } } });
  assert.deepEqual(outputs, { ready: 'true' });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(tmp, 'repro-input.json'))),
    { title: issue.title, body: issue.body, followups: [marked, 'Second observation.'] });
});

test('publish and retry update only the bot-owned artifact and marked bot comment', async () => {
  const marker = '<!-- fork-request-repro:v1 -->';
  const comments = [{ id: 8, user: { login: 'someone' }, body: marker + '\nmanual' }];
  const artifacts = [{ number: 3, name: 'Reproduction findings', creator: { login: 'someone' }, body: marker + '\nmanual' }];
  const link = 'https://github.com/aholstrup1/navcontainerhelper/issues/5/artifacts/4';
  const labels = new Set(['bug','triage:approved','repro:rejected','repro:request']);
  const currentLabels = () => [...labels].map(name => ({ name }));
  const github = {
    paginate: async () => comments,
    rest: { issues: { get: async () => ({data:{labels:currentLabels()}}),
      addLabels: async p => {p.labels.forEach(l => labels.add(l)); return {data:currentLabels()};},
      removeLabel: async p => {assert.ok(labels.delete(p.name));}, listComments() {}, createComment: async p => comments.push({ ...p, user: { login: 'github-actions[bot]' }, id: 9 }),
      updateComment: async p => { assert.equal(p.comment_id, 9); comments[1].body = p.body; } } },
    request: async (route, p) => {
      if (route.startsWith('GET')) return { data: artifacts };
      if (route.startsWith('POST')) artifacts.push({ ...p, creator: { login: 'github-actions[bot]' }, number: 4, html_url: link });
      else { assert.equal(p.artifact_number, 4); artifacts[1].body = p.body; }
      return { data: artifacts[1] };
    },
  };
  await publish({ github, context }, { REPORT_REASON: 'auth', REPRO_RESULT: 'success' });
  assert.match(comments[1].body, /\*\*Report unavailable\*\*.*workflow token/s);
  assert.deepEqual([...labels], ['bug','triage:approved','repro:rejected']);
  labels.add('repro:request');
  await publish({ github, context }, { REPORT_DATA: encode(report), REPRO_RESULT: 'success' });
  assert.deepEqual([...labels], ['bug','triage:approved','repro:approved']);
  assert.equal(artifacts.length, 2);
  assert.equal(comments.length, 2);
  assert.match(comments[1].body, /^\s*<!-- fork-request-repro:v1 -->\n✅ \*\*Issue reproduced\*\*\n\n\*\*Summary:\*\*\n\nOne path produced two warnings\.\n\n\*\*Detailed findings:\*\*\n\n\[Reproduction report\]/);
  assert.ok(comments[1].body.endsWith(`(${link})`));
  assert.equal(comments[0].body, marker + '\nmanual');
  assert.equal(artifacts[0].body, marker + '\nmanual');
  assert.ok(artifacts[1].body.endsWith(report.findings));
  assert.ok(!comments[1].body.includes(report.findings));
});
