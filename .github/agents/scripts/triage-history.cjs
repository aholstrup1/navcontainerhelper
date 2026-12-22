// Queries contain only extracted words; issue text cannot add search qualifiers.
const stop = new Set('a an the this that is are and or in to on with when of from at by after before not does do it bug pilot issue error fails failed using single'.split(' '));
const canonical = s => (s || '').toLowerCase().replace(/\s+/g, ' ').trim();
const eligible = i => !i.pull_request && !i.labels?.some(l => ['duplicate','security'].includes((l.name || '').toLowerCase()))
  && !/\b(?:duplicate of|CVE-\d|vulnerabilit|exploit|cryptanalysis|security advisory)/i.test(`${i.title} ${i.body}`);

async function candidates(github, ctx, issue) {
  const { owner, repo } = ctx.repo;
  const text = `${issue.title} ${issue.body || ''}`;
  if (!eligible(issue)) return null;
  const words = (issue.title.match(/[a-z][a-z0-9-]{2,39}/gi) || []).filter(w => !stop.has(w.toLowerCase()));
  const cmd = text.match(/\b(?:Get|Set|New|Run|Import|Export|Publish|Invoke|Install|Copy)-[A-Za-z][A-Za-z0-9]{2,45}\b/i)?.[0];
  const terms = [...new Set([cmd, words.slice(0, 3).join(' ')].filter(Boolean))];
  if (!terms.length) return null;
  const seen = new Set([canonical(issue.body)]), found = new Map();
  for (const term of terms) for (const state of ['open','closed']) {
    const { data } = await github.rest.search.issuesAndPullRequests({
      q: `repo:${owner}/${repo} is:issue is:${state} in:title,body ${term}`, per_page: 5,
    });
    if (data.incomplete_results) throw new Error('Incomplete fork search.');
    for (const i of data.items) {
      if (!Number.isSafeInteger(i.number) || i.number < 1 || i.number === issue.number || found.has(i.number) ||
          i.html_url !== `https://github.com/${owner}/${repo}/issues/${i.number}` ||
          !eligible(i) || !i.body?.trim() || seen.has(canonical(i.body))) continue;
      const body = i.body.slice(0, 1800);
      if (/-----BEGIN|github_pat_|gh[pousr]_|Bearer\s+\S|(?:password|token|secret|api[_-]?key)\s*[:=]\s*\S/i.test(`${i.title} ${body}`)) continue;
      seen.add(canonical(i.body));
      found.set(i.number, { number:i.number, state:i.state, title:i.title.slice(0,160), body });
    }
  }
  return [...found.values()];
}

function ranked(items, allowed) {
  if (!Array.isArray(items) || items.length > 20) return [];
  const result = [], seen = new Set();
  for (const item of items) {
    if (!item || !Number.isSafeInteger(item.number) || !allowed.has(item.number) || seen.has(item.number) ||
        typeof item.explanation !== 'string' || !item.explanation.trim() || item.explanation.length > 180 ||
        !/^[\p{L}\p{N} ,.'():;?!/-]+$/u.test(item.explanation) ||
        /:\/\/|www\.|github\.com|(?:[a-z\d-]+\.)+(?:com|org|net)\b|[A-Z]:\/|(?:password|token|secret|api key)\s*:|Bearer\s+\S|-----BEGIN/i.test(item.explanation)) continue;
    seen.add(item.number);
    result.push({ number:item.number, explanation:item.explanation });
    if (result.length === 3) break;
  }
  return result;
}

module.exports = { candidates, ranked, eligible };
