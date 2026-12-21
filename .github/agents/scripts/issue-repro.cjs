const fs = require('node:fs');
const path = require('node:path');

const marker = '<!-- fork-request-repro:v1 -->';
const name = 'Reproduction findings';
const bot = 'github-actions[bot]';
const titles = { reproduced: 'Issue reproduced', 'no-repro': 'No repro on this configuration', blocked: 'Blocked — not tested' };
const reasons = {
  auth: 'The workflow token was unavailable or Copilot CLI reported an authorization error.',
  cli: 'The Copilot CLI did not complete successfully; no validated observation is available.',
  unsafe: 'This request is outside the functional reproduction scope.',
  large: 'The issue and follow-ups exceed the bounded input size.',
  invalid: 'No complete, publishable report was returned; no reproduction verdict is available.',
  setup: 'The read-only job did not finish normally; setup, execution, or its time budget blocked a verdict.',
};
const fields = { configuration: 'Configuration', action: 'Action', expected: 'Expected', observed: 'Observed', evidence: 'Evidence', next: 'Next step', differences: 'Known differences', assumptions: 'Assumptions' };
const owned = c => c.user?.login === bot && c.body?.startsWith(marker + '\n');
const issueParams = ctx => ({ ...ctx.repo, issue_number: ctx.payload.issue.number });

async function intake({ github, context, core }) {
  const p = issueParams(context);
  const { data: issue } = await github.rest.issues.get(p);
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

function blocked(reason) {
  return { verdict: 'blocked', summary: reasons[reason] || reasons.invalid,
    configuration: 'Not verified.', action: 'No validated execution of the target operation.',
    expected: 'A completed functional comparison.', observed: 'No trustworthy comparison available.',
    evidence: 'Workflow status only.', next: reason === 'auth' ? 'Check workflow token permissions and Copilot access or billing policy before reapplying the label.' : 'Review the workflow status and the scope or missing prerequisite before retrying.',
    differences: 'Not applicable.', assumptions: 'None' };
}

function decode(encoded, reason, result) {
  if (result !== 'success') return blocked('setup');
  if (reason || !encoded || encoded.length > 33000) return blocked(reason);
  try {
    const r = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
    if (!Object.hasOwn(titles, r.verdict)) return blocked('invalid');
    for (const key of ['summary', ...Object.keys(fields)]) {
      const s = r[key];
      if (typeof s !== 'string' || !s.trim() || s.length > (key === 'summary' ? 350 : 4000) ||
          /[\x00-\x08\x0b-\x1f\x7f\u202a-\u202e\u2066-\u2069]|```|:\/\/|www\.|github\.com|#\d+|@[a-z\d]|[A-Z]:[\\/]|-----BEGIN|github_pat_|gh[pousr]_|Bearer\s+\S|(?:password|token|secret|api[_-]?key)\s*[:=]\s*\S/i.test(s) ||
          (key === 'summary' && /[\r\n<>`[\]]/.test(s))) return blocked('invalid');
    }
    return r;
  } catch { return blocked('invalid'); }
}

function format(r) {
  // Literal sections prevent submitted detail from becoming Markdown links/HTML.
  const summary = r.summary.replace(/[\\*_~|!]/g, '\\$&');
  const body = [marker, `# ${titles[r.verdict]}`, summary,
    ...Object.entries(fields).map(([k, heading]) => `## ${heading}\n\n\`\`\`text\n${r[k]}\n\`\`\``)].join('\n\n');
  return { body, summary };
}

async function publish({ github, context }, env = process.env) {
  const p = issueParams(context);
  const r = decode(env.REPORT_DATA, env.REPORT_REASON, env.REPRO_RESULT);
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
  const comment = `${marker}\n**${titles[r.verdict]}**\n\n**Summary:** ${summary}\n\n**Detailed findings:** [Reproduction report](${artifact.html_url})`;
  const comments = await github.paginate(github.rest.issues.listComments, { ...p, per_page: 100 });
  const previous = comments.find(owned);
  if (previous) {
    await github.rest.issues.updateComment({ ...context.repo, comment_id: previous.id, body: comment });
  } else {
    await github.rest.issues.createComment({ ...p, body: comment });
  }
}

module.exports = { intake, publish, decode, format };
