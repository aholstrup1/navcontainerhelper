const test = require('node:test');
const assert = require('node:assert/strict');
const {candidates, ranked} = require('../triage-history.cjs');
const {formatChecklist, publish, checklist} = require('../issue-triage.cjs');
const ctx = {repo:{owner:'owner',repo:'repo'},payload:{issue:{number:7},label:{name:'triage:request'}}};
const make = (number, body, extra={}) => ({number,body,title:'A similar title',html_url:`https://github.com/owner/repo/issues/${number}`, ...extra});

test('bounded fork searches include open and closed, filter copies, self, PRs and foreign/empty results', async () => {
  const queries=[];
  const target=make(7,'Run-AlPipeline emits two warnings.',{title:'Comma path warnings'});
  const items=[target,make(5,target.body),make(9,'No test',{pull_request:{}}),make(11,''),make(2,'Test X',{html_url:'https://github.com/other/repo/issues/2'}),
    make(3,'Missing path split into two warnings.'),make(6,'Missing path split into two warnings.'),make(4,'Other case',{labels:[{name:'duplicate'}]})];
  const github={rest:{search:{issuesAndPullRequests:async q=>{queries.push(q);return {data:{items}};}}}};
  assert.deepEqual((await candidates(github,ctx,target)).map(i=>i.number),[3]);
  assert.equal(queries.length,4);
  assert.ok(queries.every(q=>q.q.startsWith('repo:owner/repo is:issue ') && q.per_page===5));
  assert.ok(queries.some(q=>q.q.includes('is:closed')) && queries.some(q=>q.q.includes('is:open')));
});

test('keep agent relevance order, cap three, reject unsafe IDs/explanations and never pad', () => {
  const allowed=new Set([1,2,3,4]);
  const items=[99, '1', 4, 4, 1, 2, 3].map(number=>({number,explanation:'Same missing path triggers two warnings.'}));
  items.unshift({number:1,explanation:'follow https://other.example'});
  assert.deepEqual(ranked(items,allowed).map(i=>i.number),[4,1,2]);
  assert.deepEqual(ranked([],allowed),[]);
  assert.deepEqual(ranked(items,new Set()),[]);
});

test('publisher distinguishes matches, completed empty search and unavailable verification before closing', async () => {
  const current=make(7,'Own body',{labels:[ctx.payload.label]});
  const output={decision:'triage:approved',behaviorBug:true,reason:'Trigger is clear.',rows:checklist.map(field=>field==='BCContainerHelper Version'
    ? {field,status:'Missing',needed:true,detail:'Version used in the failing run.'} : {field,status:'Not relevant',needed:false,detail:''}),
    similar:[4,3,7,9].map(number=>({number,explanation:'Same trigger and warning.'}))};
  const encoded=Buffer.from(JSON.stringify(output)).toString('base64');
  const before=process.env.TRIAGE_CANDIDATES;
  try {
    process.env.TRIAGE_CANDIDATES='[3,4,7]';
    const calls=[]; let comment;
    const github={paginate:async()=>[],rest:{issues:{get:async({issue_number:n})=>{calls.push(n);return {data:n===7?current:make(n,'Body',n===3?{pull_request:{}}:{})};},
      listComments(){},createComment:async p=>{comment=p.body;},addLabels:async()=>({data:[]}),removeLabel:async()=>{}}}};
    await publish({github,context:ctx},encoded);
    assert.deepEqual(calls,[7,4,3]);
    assert.match(comment,/⚠️ BCContainerHelper Version\n\* ⏭️ Docker, OS and BC artifact\n\n\*\*Similar reports\*\*\n\n1\. \[#4\]\(https:\/\/github\.com\/owner\/repo\/issues\/4\) — Same trigger and warning\.\n\n\*\*Please provide/);
    assert.match(formatChecklist(output.rows),/\*\*Similar reports\*\*\n\nNot checked\n\n\*\*Please provide/);
    process.env.TRIAGE_CANDIDATES='[]';
    await publish({github,context:ctx},encoded);
    assert.match(comment,/\*\*Similar reports\*\*\n\nNone found\n\n\*\*Please provide/);
    process.env.TRIAGE_CANDIDATES='[4]';
    github.rest.issues.get=async({issue_number:n})=>{if(n!==7)throw Error('Unavailable');return {data:current};};
    await publish({github,context:ctx},encoded);
    assert.match(comment,/\*\*Similar reports\*\*\n\nUnavailable\n\n\*\*Please provide/);
  } finally { if(before===undefined)delete process.env.TRIAGE_CANDIDATES;else process.env.TRIAGE_CANDIDATES=before; }
});
