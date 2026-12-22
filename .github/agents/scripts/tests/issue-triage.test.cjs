const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { decode, intake, publish } = require('../issue-triage.cjs');
const encode = r => Buffer.from(JSON.stringify(r)).toString('base64');
const r = { decision:'triage:approved', reason:'The operation and expected warning are clear.', reply:'Thanks for the example. It gives us a concrete path to check.' };
const context = {repo:{owner:'aholstrup1',repo:'navcontainerhelper'}, payload:{issue:{number:5},label:{name:'triage:request'}}};

test('only validated triage outcomes and publishable replies are accepted', () => {
  for (const decision of ['triage:approved','triage:rejected','triage:blocked']) assert.equal(decode(encode({...r,decision})).decision,decision);
  assert.equal(decode(encode({...r,decision:'triage:blocked',reply:null})).reply,null);
  for (const data of ['', 'bad', ...[{decision:'repro:request'},{reply:'Your issue is rejected'},{reply:null},{reason:null},{reply:'Hi @user'},{reply:'token=private'}].map(p=>encode({...r,...p}))]) {
    assert.throws(()=>decode(data));
  }
});

test('snapshot includes human follow-ups only, without labels or previous outcomes', async t => {
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'triage-intake-'));
  const old=process.env.RUNNER_TEMP; process.env.RUNNER_TEMP=tmp;
  t.after(()=>{if(old===undefined)delete process.env.RUNNER_TEMP;else process.env.RUNNER_TEMP=old; fs.rmSync(tmp,{recursive:true,force:true});});
  const github={rest:{issues:{get:async()=>({data:{title:'Title',body:'Body',labels:[context.payload.label,{name:'repro:approved'}]}})}},
    paginate:{iterator:async function*(){yield {data:[{user:{type:'Bot'},body:'prior outcome'},{user:{type:'User'},body:'extra observation'}]};}}};
  await intake({github,context,core:{setOutput:(k,v)=>assert.deepEqual([k,v],['ready','true'])}});
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(tmp,'triage-input.json'))),{title:'Title',body:'Body',followups:['extra observation']});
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
  await publish({github,context},encode({...r,decision:'triage:rejected',reply:'Which posting operation failed?'}));
  assert.equal(comments.length,2); assert.ok(comments[0].body.includes('previous repro'));
  assert.ok(comments[1].body.endsWith('Which posting operation failed?'));
  assert.deepEqual([...labels],['bug','repro:approved','triage:rejected']);
});
