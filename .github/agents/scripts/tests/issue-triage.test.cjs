const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { decode, formatChecklist, intake, publish } = require('../issue-triage.cjs');
const encode = r => Buffer.from(JSON.stringify(r)).toString('base64');
const reported = {field:'BCContainerHelper Version',status:'Provided',detail:'',needed:false};
const versionAsk = {field:'BCContainerHelper Version',status:'Missing',detail:'The helper version used in the failing pipeline run.',needed:true};
const r = { behaviorBug:true, decision:'triage:approved', reason:'The operation and expected warning are clear.', rows:[
  {field:'Trigger',status:'Provided',detail:'A comma in the app name.',needed:false},
  reported,
] };
const missing = {behaviorBug:true, decision:'triage:rejected',reason:'The posting action determines what to test.',rows:[
  {field:'Posting operation',status:'Missing',detail:'Name the transaction that failed to post.',needed:true},
  reported,
]};
const context = {repo:{owner:'aholstrup1',repo:'navcontainerhelper'}, payload:{issue:{number:5},label:{name:'triage:request'}}};

test('only validated triage outcomes and publishable replies are accepted', () => {
  for (const item of [r,missing,{...r,decision:'triage:blocked',rows:null}]) assert.deepEqual(decode(encode(item)),item);
  for (const data of ['', 'bad', ...[{decision:'repro:request'},{decision:'triage:rejected'},{rows:null},{reason:null},{rows:[r.rows[0]]},{rows:[{...reported,status:'Not relevant'}]},{decision:'triage:rejected',rows:[versionAsk]},{rows:[{...r.rows[0],detail:'token=private'}]},{rows:[{...missing.rows[0],status:'Provided'}]}].map(p=>encode({...r,...p}))]) {
    assert.throws(()=>decode(data));
  }
});

test('approved when the version is supplied in the affected log, or when it still needs asking for', () => {
  assert.equal(formatChecklist(decode(encode(r)).rows),'### Triage checklist\n\n* ✅ Trigger\n* ✅ BCContainerHelper Version\n\n**Information status**\n\nAll information needed from the reporter for this triage step has been provided.');
  const pending = decode(encode({...r, rows:[r.rows[0],versionAsk]}));
  assert.equal(pending.decision,'triage:approved');
  assert.equal(formatChecklist(pending.rows),'### Triage checklist\n\n* ✅ Trigger\n* ⚠️ BCContainerHelper Version\n\nPlease provide the following missing information:\n\n* BCContainerHelper Version: The helper version used in the failing pipeline run.');
  assert.equal(formatChecklist(missing.rows),'### Triage checklist\n\n* ⚠️ Posting operation\n* ✅ BCContainerHelper Version\n\nPlease provide the following missing information:\n\n* Posting operation: Name the transaction that failed to post.');
});

test('snapshot includes human follow-ups only, without labels or previous outcomes', async t => {
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'triage-intake-'));
  const old=process.env.RUNNER_TEMP; process.env.RUNNER_TEMP=tmp;
  t.after(()=>{if(old===undefined)delete process.env.RUNNER_TEMP;else process.env.RUNNER_TEMP=old; fs.rmSync(tmp,{recursive:true,force:true});});
  const github={rest:{issues:{get:async()=>({data:{title:'Title',body:'Body',labels:[context.payload.label,{name:'repro:approved'}]}})}},
    paginate:{iterator:async function*(){yield {data:[{user:{type:'Bot'},body:'Other repro used BCCH 6.1.21'},{user:{type:'User'},body:'Failing run log: BcContainerHelper is version 6.1.19'}]};}}};
  await intake({github,context,core:{setOutput:(k,v)=>assert.deepEqual([k,v],['ready','true'])}});
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(tmp,'triage-input.json'))),{title:'Title',body:'Body',followups:['Failing run log: BcContainerHelper is version 6.1.19']});
});

test('valid outcomes consume only triage labels and upsert only the triage bot reply; errors do not mutate', async () => {
  const labels=new Set(['bug','repro:approved','triage:blocked','triage:request']);
  const comments=[{id:1,user:{login:'github-actions[bot]'},body:'<!-- fork-request-repro:v1 -->\nprevious repro'}];
  const state=()=>[...labels].map(name=>({name}));
  const github={paginate:async()=>comments,rest:{issues:{
    get:async()=>({data:{labels:state()}}), listComments(){},
    createComment:async({body})=>comments.push({id:2,user:{login:'github-actions[bot]'},body}),
    updateComment:async({comment_id,body})=>{assert.equal(comment_id,2); comments[1].body=body;},
    addLabels:async p=>{p.labels.forEach(l=>labels.add(l));return {data:state()};},
    removeLabel:async({name})=>assert.ok(labels.delete(name)),
  }}};
  await assert.rejects(publish({github,context},'bad'));
  assert.equal(comments.length,1); assert.ok(labels.has('triage:blocked'));
  await publish({github,context},encode(r));
  assert.deepEqual([...labels],['bug','repro:approved','triage:approved']);
  labels.add('triage:request');
  await publish({github,context},encode(missing));
  assert.equal(comments.length,2); assert.ok(comments[0].body.includes('previous repro'));
  assert.ok(comments[1].body.endsWith('Please provide the following missing information:\n\n* Posting operation: Name the transaction that failed to post.'));
  assert.deepEqual([...labels],['bug','repro:approved','triage:rejected']);
});
