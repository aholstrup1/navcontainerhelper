const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { decode, formatChecklist, intake, publish, checklist } = require('../issue-triage.cjs');
const encode = r => Buffer.from(JSON.stringify(r)).toString('base64');
const reported = {field:'BCContainerHelper Version',status:'Provided',detail:'',needed:false};
const versionAsk = {field:'BCContainerHelper Version',status:'Missing',detail:'The helper version used in the failing pipeline run.',needed:true};
const rows = (...overrides) => checklist.map(field => overrides.find(r=>r.field===field) || {field,status:'Not relevant',detail:'',needed:false});
const r = { kind:'bug', decision:'triage:approved', reason:'The operation and expected warning are clear.', rows:rows(
  {field:'Repro steps',status:'Provided',detail:'A comma in the app name.',needed:false}, reported) };
const missing = {kind:'bug', decision:'triage:rejected',reason:'The posting action determines what to test.',rows:rows(
  {field:'Repro steps',status:'Missing',detail:'Name the transaction that failed to post.',needed:true}, reported)};
const context = {repo:{owner:'aholstrup1',repo:'navcontainerhelper'}, payload:{issue:{number:5},label:{name:'triage:request'}}};

test('only validated triage outcomes and publishable replies are accepted', () => {
  for (const item of [r,missing,{...r,decision:'triage:blocked',rows:null}]) assert.deepEqual(decode(encode(item)),item);
  for (const data of ['', 'bad', ...[{decision:'repro:request'},{decision:'triage:rejected'},{rows:null},{reason:null},{rows:[r.rows[0]]},{rows:[{...reported,status:'Not relevant'}]},{decision:'triage:rejected',rows:[versionAsk]},{rows:[{...r.rows[0],detail:'token=private'}]},{rows:[{...missing.rows[0],status:'Provided'}]}].map(p=>encode({...r,...p}))]) {
    assert.throws(()=>decode(data));
  }
});

test('approved when the version is supplied in the affected log, or when it still needs asking for', () => {
  assert.match(formatChecklist(decode(encode(r)).rows),/✅ BCContainerHelper Version[\s\S]*\*\*Information status\*\*/);
  const pending = decode(encode({...r, rows:rows(r.rows[0],versionAsk)}));
  assert.equal(pending.decision,'triage:approved');
  assert.match(formatChecklist(pending.rows),/⚠️ BCContainerHelper Version[\s\S]*\*\*Please provide the following missing information:\*\*\n\n\* BCContainerHelper Version: The helper version used in the failing pipeline run\.$/);
  assert.match(formatChecklist(missing.rows),/⚠️ Repro steps[\s\S]*\*\*Please provide the following missing information:\*\*\n\n\* Repro steps: Name the transaction that failed to post\.$/);
});

test('host, container and incomplete intakes render exactly the same ordered fields; no synthesized rows', () => {
  const expected=['Repro steps','Expected vs observed','Logs','BCContainerHelper Version','Docker, OS and BC artifact'];
  const container=rows(reported,{field:expected[4],status:'Missing',detail:'Isolation mode used in the failing run.',needed:true});
  assert.ok(formatChecklist(container).includes('* ⚠️ Docker, OS and BC artifact'));
  assert.ok(formatChecklist(container).endsWith('**Please provide the following missing information:**\n\n* Isolation mode used in the failing run.'));
  for(const sample of [r,missing,{...r,rows:container}]) {
    const body=formatChecklist(decode(encode({...sample,rows:[...sample.rows].reverse()})).rows);
    assert.deepEqual([...body.matchAll(/^\* (?:✅|⏭️|⚠️) (.+)$/gm)].map(m=>m[1]),expected);
  }
  for(const invalid of [r.rows.slice(1),[...r.rows,r.rows[0]],r.rows.map((v,i)=>i===1?r.rows[0]:v),r.rows.map((v,i)=>i===1?{...v,field:'Other'}:v)]) assert.throws(()=>decode(encode({...r,rows:invalid})));
});

test('snapshot includes human follow-ups only, without labels or previous outcomes', async t => {
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'triage-intake-'));
  const old=process.env.RUNNER_TEMP; process.env.RUNNER_TEMP=tmp;
  t.after(()=>{if(old===undefined)delete process.env.RUNNER_TEMP;else process.env.RUNNER_TEMP=old; fs.rmSync(tmp,{recursive:true,force:true});});
  const github={rest:{search:{issuesAndPullRequests:async()=>({data:{items:[]}})},issues:{get:async()=>({data:{title:'Title',body:'Body',labels:[context.payload.label,{name:'repro:approved'}]}})}},
    paginate:{iterator:async function*(){yield {data:[{user:{type:'Bot'},body:'Other repro used BCCH 6.1.21'},{user:{type:'User'},body:'Failing run log: BcContainerHelper is version 6.1.19'}]};}}};
  const outputs = {};
  await intake({github,context,core:{setOutput:(k,v)=>{outputs[k]=v;}}});
  assert.deepEqual(outputs,{candidates:'[]',ready:'true'});
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(tmp,'triage-input.json'))),{title:'Title',body:'Body',followups:['Failing run log: BcContainerHelper is version 6.1.19']});
});

test('valid outcomes consume only triage labels and upsert only the triage bot reply; errors do not mutate', async () => {
  const labels=new Set(['bug','repro:approved','triage:blocked','triage:request']);
  const comments=[{id:1,user:{login:'github-actions[bot]'},body:'<!-- fork-request-repro:v1 -->\nprevious repro'}];
  const state=()=>[...labels].map(name=>({name}));
  const github={paginate:async()=>comments,rest:{issues:{
    get:async()=>({data:{labels:state()}}), listComments(){},
    createComment:async({body})=>comments.push({id:Math.max(...comments.map(c=>c.id))+1,user:{login:'github-actions[bot]'},body}),
    updateComment:async({comment_id,body})=>{comments.find(c=>c.id===comment_id).body=body;},
    deleteComment:async({comment_id})=>{const index=comments.findIndex(c=>c.id===comment_id);assert.notEqual(index,-1);comments.splice(index,1);},
    addLabels:async p=>{p.labels.forEach(l=>labels.add(l));return {data:state()};},
    removeLabel:async({name})=>assert.ok(labels.delete(name)),
  }}};
  await publish({github,context},'bad');
  assert.equal(comments.length,2); assert.match(comments[1].body,/Triage unavailable/);
  assert.deepEqual([...labels],['bug','repro:approved','triage:blocked','triage:request']);
  const notice=comments[1];
  await publish({github,context},'bad');
  assert.equal(comments.length,2);
  await publish({github,context},encode(r));
  assert.equal(comments.includes(notice),false);
  assert.ok(comments[1].body.startsWith('<!-- fork-request-triage:v1 -->\n### Bug\n\n### Triage checklist'));
  assert.doesNotMatch(comments[1].body,/maintainer|request reproduction/i);
  assert.deepEqual([...labels],['bug','repro:approved','triage:approved']);
  labels.add('triage:request');
  await publish({github,context},encode(missing));
  assert.equal(comments.length,2); assert.ok(comments[0].body.includes('previous repro'));
  assert.ok(comments[1].body.endsWith('**Please provide the following missing information:**\n\n* Repro steps: Name the transaction that failed to post.'));
  assert.deepEqual([...labels],['bug','repro:approved','triage:rejected']);
  const lastValid=comments[1].body;
  labels.add('triage:request');
  await publish({github,context},encode({...r, rows:r.rows.slice(1)}));
  assert.equal(comments[1].body,lastValid);
  assert.match(comments[2].body,/`row-count`/);
  assert.ok(comments[2].body.startsWith(notice.body.split('\n')[0]));
  const invalid = encode({...r, rows:r.rows.slice(1)});
  await publish({github,context}, invalid);
  assert.equal(comments.length,3);
  assert.equal(comments[1].body,lastValid);
  assert.doesNotMatch(comments[2].body,/Triage checklist|triage:rejected/);
  assert.deepEqual([...labels],['bug','repro:approved','triage:rejected','triage:request']);
  for (const [kind,reason,nextAction,heading] of [
    ['feature','Selecting this combination would let builds stay on one major.','Decide whether to support this combination.','Feature Request'],
    ['uncertain','The expected behavior for this combination is unclear.','Should this selection accept a major version?','Unclear (bug or feature request)'],
  ]) {
    labels.add('triage:request');
    const decision=kind==='feature'?'feature request':'triage:blocked';
    const routing={kind,reason,nextAction,decision,rows:null};
    assert.throws(()=>decode(encode({...routing,decision:'triage:approved'})));
    assert.throws(()=>decode(encode({...routing,decision:kind==='feature'?'triage:blocked':'feature request'})));
    assert.throws(()=>decode(encode({...r,decision:'feature request'})));
    await publish({github,context},encode(routing));
    assert.ok(comments[1].body.startsWith(`<!-- fork-request-triage:v1 -->\n### ${heading}\n\n${reason}`));
    assert.ok(comments[1].body.endsWith(`**Next step — maintainer:** ${nextAction}`));
    assert.doesNotMatch(comments[1].body,/Triage checklist|provide the following/);
    assert.deepEqual([...labels],['bug','repro:approved',decision]);
  }
});

test('checkout context supplies actual cmdlet help but never interprets missing documentation as policy', () => {
  const {documentation}=require('../triage-docs.cjs');
  const input={title:'Artifact selection',body:'Get-BCArtifactUrl -Version 29 -Select Weekly',followups:[]};
  const docs=documentation(input);
  const help=docs.find(d=>d.source==='Artifacts/Get-BCArtifactUrl.ps1');
  assert.match(help.excerpt,/Weekly only works with Sandbox artifacts/);
  assert.doesNotMatch(help.excerpt,/throw |cannot specify version/i);
  assert.deepEqual(documentation({...input,body:'Unknown-ImaginaryCommand'}),[]);
});
