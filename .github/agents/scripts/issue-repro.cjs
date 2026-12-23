const fs = require('node:fs');
const path = require('node:path');

const marker = '<!-- fork-request-repro:v1 -->';
const name = 'Reproduction findings';
const bot = 'github-actions[bot]';
const titles = { reproduced: 'Issue reproduced', 'no-repro': 'No repro on this configuration', blocked: 'Blocked — not tested', unavailable: 'Report unavailable' };
const request = 'repro:request';
const outcomes = ['repro:approved', 'repro:rejected', 'repro:blocked'];
function disposition(r) {
  if (r.verdict === 'reproduced') return r.fixReady
    ? { title: titles.reproduced, label: outcomes[0] }
    : { title: 'Issue reproduced; not fix-ready', label: outcomes[2] };
  return { title: titles[r.verdict], label: ({ 'no-repro': outcomes[1], blocked: outcomes[2] })[r.verdict] };
}
const reasons = {
  auth: 'The workflow token was unavailable or Copilot CLI reported an authorization error.',
  cli: 'The Copilot CLI did not complete successfully; no validated observation is available.',
  unsafe: 'This request is outside the functional reproduction scope.',
  large: 'The issue and follow-ups exceed the bounded input size.',
  missing: 'The publisher received no report payload.',
  size: 'The report exceeded the transport size limit.',
  safety: 'The producer withheld the report after a safety check.',
  encoding: 'The report transport encoding was invalid.',
  json: 'The findings file did not contain a complete JSON report.',
  file: 'The findings file was unsafe, unreadable, or changed during collection.',
  schema: 'The report did not match the required object or verdict.',
  assumptions: 'The findings did not end with a nonempty Assumptions section.',
  markup: 'The findings contained an unsafe link or unsupported Markdown structure.',
  summary: 'The comment summary was missing, too long, or not plain text.',
  findings: 'The detailed findings were missing or exceeded the publication limit.',
  setup: 'The read-only job did not finish normally; setup, execution, or its time budget blocked a verdict.',
  deadline: 'The repro execution step reached the 60-minute deadline without a validated report. The last target operation and its result are unknown.',
};
const owned = c => c.user?.login === bot && c.body?.startsWith(marker + '\n');
const issueParams = ctx => ({ ...ctx.repo, issue_number: ctx.payload.issue.number });

async function intake({ github, context, core }) {
  const p = issueParams(context);
  const { data: issue } = await github.rest.issues.get(p);
  if (context.payload.label?.name !== request || !issue.labels.some(l => l.name === request)) return;
  const snapshot = { title: issue.title, body: issue.body || '', followups: [] };
  let length = snapshot.title.length + snapshot.body.length;
  for await (const { data } of github.paginate.iterator(github.rest.issues.listComments, { ...p, per_page: 100 })) {
    for (const c of data) {
      if (owned(c)) continue;
      length += (c.body || '').length;
      if (length > 96000) return core.setOutput('reason', 'large');
      snapshot.followups.push(c.body || '');
    }
  }
  if (length > 96000) return core.setOutput('reason', 'large');
  const text = JSON.stringify([issue.labels, snapshot]);
  // Early rejection only; the agent must independently decline unsafe requests.
  if (/\b(?:security|exploits?|exploitability|vulnerabilit(?:y|ies)|CVE-\d+|credential theft|cryptanalysis|cryptographic weakness|remote code execution|privilege escalation)\b/i.test(text)) {
    return core.setOutput('reason', 'unsafe');
  }
  fs.writeFileSync(path.join(process.env.RUNNER_TEMP, 'repro-input.json'), JSON.stringify(snapshot), { flag: 'wx' });
  core.setOutput('ready', 'true');
}

function failure(reason, detail) {
  const skipped = reason === 'unsafe' || reason === 'large';
  const summary = detail || (Object.hasOwn(reasons, reason) ? reasons[reason] : reasons.missing);
  const execution = skipped ? 'Preflight stopped before invoking the agent.' : 'Whether the target operation ran is unknown.';
  const next = reason === 'auth' ? 'Check workflow token permissions and Copilot access or billing policy.' : 'Review the workflow status and the missing prerequisite before retrying.';
  return { verdict: skipped ? 'blocked' : 'unavailable', reason, summary,
    findings: `${summary} ${execution}\n\n${next} There is no verified fix handoff.\n\n## Assumptions\n\nNone` };
}

function decode(encoded, reason, result) {
  if (result !== 'success') return failure(reason === 'deadline' ? 'deadline' : 'setup');
  if (reason || !encoded) return failure(reason || 'missing');
  if (encoded.length > 33000) return failure('size');
  try {
    const bytes = Buffer.from(encoded, 'base64');
    if (bytes.toString('base64') !== encoded) return failure('encoding');
    let text = new TextDecoder('utf-8', { fatal: true }).decode(bytes).trim();
    // Accept one enclosing JSON fence, never search prose/tool output for a verdict.
    const envelope = /^```json[ \t]*\r?\n([\s\S]*)\r?\n```$/i.exec(text);
    if (envelope) text = envelope[1].trim();
    if (!text.startsWith('{') || !text.endsWith('}')) return failure(null, 'The CLI response had an unexpected outer format; a single JSON object was required.');
    const r = JSON.parse(text);
    if (!r || typeof r !== 'object' || !['reproduced','no-repro','blocked'].includes(r.verdict) ||
        Object.keys(r).some(k => !['verdict', 'operationReached', 'execution', 'runtimeEvidence', 'fixReady', 'observation', 'correction', 'assertion', 'summary', 'findings'].includes(k))) return failure('schema');
    if (!['host-operation','live-boundary','stubbed-boundary','not-run'].includes(r.execution) ||
        (['stubbed-boundary','not-run'].includes(r.execution) && r.verdict !== 'blocked')) return failure('schema');
    if (r.operationReached !== (r.verdict !== 'blocked') || typeof r.fixReady !== 'boolean' ||
        (r.fixReady && r.verdict !== 'reproduced')) return failure('schema');
    // Machine evidence is never inferred from the Markdown. Only fix-ready
    // matches supply a specific correction and verification assertion.
    for (const key of ['observation', 'runtimeEvidence', 'correction', 'assertion']) {
      const s = r[key];
      if (typeof s !== 'string' || s.length > 1000 ||
          ((key === 'observation' || key === 'runtimeEvidence' || r.fixReady) ? (!s.trim() || /^(?:none|unknown|n\/a|tbd)\.?$/i.test(s.trim())) : s !== '')) return failure('schema');
      if (unsafeText(s)) return failure('safety');
    }
    for (const key of ['summary', 'findings']) {
      if (typeof r[key] === 'string') r[key] = r[key].replace(/\r\n/g, '\n');
      const s = r[key];
      if (typeof s !== 'string' || !s.trim()) return failure(key, `The ${key} field was missing, empty, or not text.`);
      if (s.length > (key === 'summary' ? 350 : 18000)) return failure(key, `The ${key} field exceeded its length limit.`);
      if (unsafeText(s)) return failure('safety', `The ${key} field failed the publication safety check.`);
      if (key === 'summary' && /[\r\n<>`[\]]/.test(s)) return failure('summary', 'The summary was not a plain-text paragraph.');
    }
    // Keep headings, lists, emphasis and inline code, but not active Markdown,
    // references, raw HTML or character entities supplied by the agent.
    if (/\]\s*(?:\(|\[|:)|<\s*[/!]?[a-z][^>]*(?:\s|\/)[^>]*>|~~~|&(?:#|[a-z][a-z\d]*;)/i.test(r.findings)) return failure('markup');
    let fence = false, inAssumptions = false, hasAssumption = false, hasMain = false;
    for (const line of r.findings.split('\n')) {
      if (/^\s*```/.test(line)) {
        if (!(fence ? /^``` *$/ : /^```(?:text|powershell|ps1)? *$/i).test(line)) return failure('markup');
        fence = !fence;
      } else if (!fence && /^## Assumptions\s*$/.test(line)) {
        if (inAssumptions || !hasMain) return failure('assumptions');
        inAssumptions = true;
      } else if (line.trim()) {
        if (inAssumptions && !fence && /^ {0,3}(?:#{1,6}(?:\s|$)|[-=]+[ \t]*$)/.test(line)) return failure('assumptions');
        if (inAssumptions) hasAssumption = true; else hasMain = true;
      }
    }
    if (fence || !hasAssumption) return failure('assumptions');
    return r;
  } catch { return failure('json'); }
}

function unsafeText(s) {
  return /[\x00-\x08\x0b-\x1f\x7f\u202a-\u202e\u2066-\u2069]|:\/\/|www\.|github\.com|#\d+|@[a-z\d]|[A-Z]:[\\/]|-----BEGIN|github_pat_|gh[pousr]_|Bearer\s+\S|(?:password|token|secret|api[_-]?key)\s*[:=]\s*\S/i.test(s);
}

function format(r) {
  const summary = r.summary.replace(/[\\*_~|!]/g, '\\$&');
  // Neutralize raw HTML, link delimiters and entity references outside literal blocks.
  let fence = false;
  const markdown = r.findings.split('\n').map(line => {
    if (/^```/.test(line)) { fence = !fence; return line; }
    return fence ? line : line.replace(/[&<>\[\]]/g, ch => `&#${ch.charCodeAt(0)};`);
  }).join('\n');
  const body = [marker, `# ${disposition(r).title}`, markdown].join('\n\n');
  return { body, summary };
}

async function publish({ github, context }, env = process.env) {
  const p = issueParams(context);
  const labels = (await github.rest.issues.get(p)).data.labels.map(l => l.name);
  if (context.payload.label?.name !== request || !labels.includes(request)) return;
  const r = decode(env.REPORT_DATA, env.REPORT_REASON, env.REPRO_RESULT);
  const { title, label } = disposition(r);
  const { body, summary } = format(r);
  const route = '/repos/{owner}/{repo}/issues/{issue_number}/artifacts';
  let existing;
  // Unlike issue comments, this endpoint has no Link pagination headers.
  for (let page = 1; !existing; page++) {
    const { data } = await github.request(`GET ${route}`, { ...p, per_page: 100, page });
    existing = data.find(a => a.creator?.login === bot && a.name === name && a.body?.startsWith(marker + '\n'));
    if (data.length < 100) break;
  }
  const { data: artifact } = existing
    ? await github.request(`PATCH ${route}/{artifact_number}`, { ...p, artifact_number: existing.number, name, body })
    : await github.request(`POST ${route}`, { ...p, name, type: 'generic', body });
  if (!Number.isSafeInteger(artifact.number) || artifact.number < 1 ||
      artifact.html_url !== `https://github.com/${p.owner}/${p.repo}/issues/${p.issue_number}/artifacts/${artifact.number}`) {
    throw new Error('Artifact response did not confirm a canonical link on this fork issue.');
  }
  const icon = label === 'repro:approved' ? '✅' : label === 'repro:rejected' ? '🔎' : label === 'repro:blocked' ? '⏸️' : '⚠️';
  const comment = `${marker}\n${icon} **${title}**\n\n**Summary:**\n\n${summary}\n\n**Detailed findings:**\n\n[Reproduction report](${artifact.html_url})`;
  const comments = await github.paginate(github.rest.issues.listComments, { ...p, per_page: 100 });
  const previous = comments.find(owned);
  if (previous) {
    await github.rest.issues.updateComment({ ...context.repo, comment_id: previous.id, body: comment });
  } else {
    await github.rest.issues.createComment({ ...p, body: comment });
  }
  // Never replace the issue's label list: unrelated labels can change while we publish.
  if (label) {
    const { data: current } = await github.rest.issues.addLabels({ ...p, labels: [label] });
    for (const old of current) {
      if (old.name !== label && outcomes.includes(old.name)) await github.rest.issues.removeLabel({ ...p, name: old.name });
    }
  }
  await github.rest.issues.removeLabel({ ...p, name: request });
}

module.exports = { intake, publish, decode, format, disposition };
