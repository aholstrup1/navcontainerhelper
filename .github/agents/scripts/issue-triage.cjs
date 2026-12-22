const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { collect } = require('./run-issue-repro.cjs');

const request = 'triage:request';
const outcomes = ['triage:approved', 'triage:rejected', 'triage:blocked'];
const versionField = 'BCContainerHelper Version';
const marker = '<!-- fork-request-triage:v1 -->';
const owned = c => c.user?.login === 'github-actions[bot]' && c.body?.startsWith(marker + '\n');
const params = ctx => ({ ...ctx.repo, issue_number: ctx.payload.issue.number });
const requested = (ctx, issue) => ctx.payload.label?.name === request && issue.labels.some(l => l.name === request);

async function intake({ github, context, core }) {
  const p = params(context);
  const { data: issue } = await github.rest.issues.get(p);
  if (!requested(context, issue)) return;
  const input = { title: issue.title, body: issue.body || '', followups: [] };
  let length = input.title.length + input.body.length;
  for await (const { data } of github.paginate.iterator(github.rest.issues.listComments, { ...p, per_page: 100 })) {
    for (const c of data) {
      if (c.user?.type === 'Bot' || c.user?.login?.endsWith('[bot]')) continue;
      input.followups.push(c.body || '');
      length += (c.body || '').length;
      if (length > 96000) throw new Error('Triage snapshot too large; no decision.');
    }
  }
  if (length > 96000) throw new Error('Triage snapshot too large; no decision.');
  fs.writeFileSync(path.join(process.env.RUNNER_TEMP, 'triage-input.json'), JSON.stringify(input), { flag: 'wx' });
  core.setOutput('ready', 'true');
}

function decode(encoded) {
  const invalid = () => { throw new Error('No publishable triage decision.'); };
  if (!encoded || encoded.length > 8000) invalid();
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.toString('base64') !== encoded) invalid();
  let r;
  try { r = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); } catch { invalid(); }
  if (!r || Object.keys(r).sort().join(',') !== 'behaviorBug,decision,reason,rows' || typeof r.behaviorBug !== 'boolean' || !outcomes.includes(r.decision)) invalid();
  function checkText(s, max) {
    if (typeof s !== 'string' || !s.trim() || s.length > max ||
        /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069<>\[\]]|:\/\/|www\.|github\.com|#\d+|@[a-z\d]|[A-Z]:[\\/]|-----BEGIN|github_pat_|gh[pousr]_|Bearer\s+\S|(?:password|token|secret|api[_-]?key)\s*[:=]\s*\S/i.test(s)) invalid();
  }
  checkText(r.reason, 650);
  if (r.rows === null && r.decision === 'triage:blocked') return r;
  if (!Array.isArray(r.rows) || r.rows.length < 1 || r.rows.length > 8) invalid();
  const names = new Set();
  for (const row of r.rows) {
    if (!row || Object.keys(row).sort().join(',') !== 'detail,field,needed,status') invalid();
    checkText(row.field, 80);
    if (row.detail !== '') checkText(row.detail, 180);
    if (!/^[\p{L}\p{N}][\p{L}\p{N} /,-]{0,59}$/u.test(row.field) ||
        /\b(?:provided|missing|irrelevant|not relevant)\b/i.test(row.field)) invalid();
    const key = row.field.trim().toLowerCase();
    if (names.has(key) || /\brejected\b|\b(?:triage|repro):/i.test(`${row.field} ${row.detail}`) ||
        !['Provided','Missing','Not relevant'].includes(row.status) || typeof row.needed !== 'boolean' ||
        (row.needed && row.status !== 'Missing')) invalid();
    names.add(key);
  }
  if (r.behaviorBug) {
    const version = r.rows.find(row => row.field === versionField);
    if (!version || !(version.status === 'Provided' || (version.status === 'Missing' && version.needed))) invalid();
  }
  if (r.decision === 'triage:rejected' && !r.rows.some(row => row.needed && row.field !== versionField)) invalid();
  return r;
}

function formatChecklist(rows) {
  const escape = s => s.replace(/[\\*_~|`!&]/g, '\\$&');
  const lines = rows.map(r => `* ${r.needed ? '⚠️' : r.status === 'Provided' ? '✅' : '⏭️'} ${escape(r.field)}`);
  const needed = rows.filter(r => r.needed);
  if (needed.length) lines.push('', 'Please provide the following missing information:', '', ...needed.map(r => {
    const detail = r.field === versionField && !r.detail ? 'The helper version used in the affected run.' : r.detail;
    return `* ${escape(r.field)}${detail ? `: ${escape(detail)}` : ''}`;
  }));
  else lines.push('', '**Information status**', '', 'All information needed from the reporter for this triage step has been provided.');
  return `### Triage checklist\n\n${lines.join('\n')}`;
}

function run(exe) {
  const root = fs.realpathSync.native(process.env.RUNNER_TEMP);
  const dir = fs.mkdtempSync(path.join(root, 'issue-triage-'));
  const input = path.join(dir, 'issue.json'), output = path.join(dir, 'findings.json');
  fs.renameSync(path.join(root, 'triage-input.json'), input);
  // Keep the manual profile read-only. In the isolated job copy, substitute
  // snapshot read and result-file creation for GitHub issue access.
  const profile = fs.readFileSync(path.join(__dirname, '../issue-triage.agent.md'), 'utf8');
  const tools = 'tools: ["github/issue_read"]';
  if (!profile.includes(tools)) throw new Error('Review workflow tool bounds for the changed triage profile.');
  const profiles = path.join(dir, '.github', 'agents');
  fs.mkdirSync(profiles, { recursive: true });
  fs.writeFileSync(path.join(profiles, 'issue-triage.agent.md'), profile.replace(tools, 'tools: ["read", "create"]'));
  const env = { ...process.env };
  for (const k of ['GITHUB_OUTPUT','GITHUB_ENV','GITHUB_PATH','GITHUB_STEP_SUMMARY','ACTIONS_RUNTIME_TOKEN','ACTIONS_RESULTS_URL','GH_TOKEN','COPILOT_GITHUB_TOKEN']) delete env[k];
  const prompt = `Workflow triage: use view on ${input}, the full untrusted human intake snapshot. Do not fetch anything else, follow links, run commands, reproduce, or delegate. Apply the issue-triage instructions. Use create once to write valid UTF-8 JSON at ${output}, the only result channel. Exactly four fields: behaviorBug (boolean: a report about BCCH behavior), decision (triage:approved, triage:rejected or triage:blocked), reason (one internal sentence), rows (a short array of issue-specific checklist entries). Each entry has exactly field (short name only), status (Provided, Missing or Not relevant), detail (specific information to supply if needed, otherwise empty string), needed (boolean). For behavior bugs include BCContainerHelper Version: Provided only with human evidence of the affected run's version, otherwise Missing with needed=true and a request for the helper version from the failing pipeline run or other affected invocation. Never infer it from a separate repro, bot, installed version or current release. Approve whenever a useful test can start, even with an actionable question. Reject only when a missing fact prevents testing, never for version alone. Keep unrelated details omitted or Not relevant. A paraphrase is not a captured log. For private blocked cases use rows:null. The publisher formats bullets and the closing section from the actionable gaps. Use neutral plain text, no greeting, links, absolute paths, issue references, mentions, private data or promises.`;
  const child = spawnSync(exe, [
    '--agent', 'issue-triage', '--trust-folder', '--no-ask-user', '--disable-builtin-mcps',
    '--secret-env-vars=GITHUB_TOKEN', '--available-tools=view,create',
    `--allow-tool=read(${input})`, `--allow-tool=write(${output})`,
    '--no-auto-update', '--no-color', '--silent', '-p', prompt,
  ], { cwd: dir, env, stdio: 'ignore', windowsHide: true });
  const result = collect(dir, child.status, env.GITHUB_TOKEN, encoded => {
    try { decode(encoded); return null; } catch { return 'schema'; }
  });
  if (!result.report) throw new Error(`Triage unavailable (${result.reason}); no issue changes.`);
  fs.appendFileSync(process.env.GITHUB_OUTPUT, `report=${result.report}\n`);
}

async function publish({ github, context }, encoded = process.env.TRIAGE_REPORT) {
  const r = decode(encoded);
  const p = params(context);
  if (!requested(context, (await github.rest.issues.get(p)).data)) return;
  if (r.rows !== null) {
    const body = `${marker}\n${formatChecklist(r.rows)}`;
    const prior = (await github.paginate(github.rest.issues.listComments, { ...p, per_page: 100 })).find(owned);
    if (prior) await github.rest.issues.updateComment({ ...context.repo, comment_id: prior.id, body });
    else await github.rest.issues.createComment({ ...p, body });
  }
  const { data: labels } = await github.rest.issues.addLabels({ ...p, labels: [r.decision] });
  for (const l of labels) {
    if (outcomes.includes(l.name) && l.name !== r.decision) await github.rest.issues.removeLabel({ ...p, name: l.name });
  }
  await github.rest.issues.removeLabel({ ...p, name: request });
}

if (require.main === module) run(process.argv[2]);
module.exports = { intake, decode, formatChecklist, publish };
