import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {createHash} from 'node:crypto';
import {AgentRuntime} from './agent-runtime.mjs';
import {ChatStore} from '../chat-store.mjs';
import {defaultSettings} from './settings.mjs';

const finish = answer => JSON.stringify({decision:'finish',answer});
const submit = interactions => JSON.stringify({decision:'propose',intent:'Perform the requested browser step',actions:interactions});
const click = ref => ({type: 'click', ref});
const ok = () => ({dispatched: true, refused: null, error: null, detail: 'ok'});
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jC1sAAAAASUVORK5CYII=', 'base64');
async function until(fn) { const start = Date.now(); while (!fn()) { if (Date.now() - start > 3000) throw Error('timed out'); await sleep(5); } }
async function idle(r) { await until(() => !r.active); }
function slow(text) { return async ({signal}) => { await sleep(10000, null, {signal}); return text; }; }
async function setup(t, {script = [], interactions = [], interactionDelay = 0, caps = {}, settings = {}, checks = [], onBegin, countTokens, host: given} = {}) {
  const dataRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-runtime-test-'));
  const model = {requests: [], aborted: [], countTokens: countTokens || (async () => 100), async complete(req) {
    const i = this.requests.length; this.requests.push(req); req.signal.addEventListener('abort', () => {this.aborted[i] = true;});
    const step = script[i] ?? finish('done');
    if (step instanceof Error) throw step;
    const text = typeof step === 'function' ? await step(req) : step;
    return {text, usage: {completion_tokens: 1}, timings: {}, ms: 1};
  }};
  const host = given ?? {calls: [], released: 0, stopped: 0,
    async begin(run) { if (onBegin) await onBegin(run); }, async release() { this.released++; }, async stop() { this.stopped++; },
    async agent(run, req) {
      this.calls.push(req);
      if (req.fn === 'observe') {
        const filename = path.join(run.workspace, 'shot.png'); await fs.writeFile(filename, png);
        return {value: {tree: '[5] button Pay', url: 'http://fixture/', title: 'fixture', targetId: 'tab-1', imageId: 'image-1', unstable: false, meta: {}}, images: [{path: filename}]};
      }
      if (req.fn === 'interact') { await sleep(interactionDelay); const step = interactions.shift() || ok(); if (step instanceof Error) throw step; return {value: step}; }
      return {value: {lines: ['page detail']}};
    },
  };
  const agent = {...defaultSettings(dataRoot), ...settings, caps: {...defaultSettings(dataRoot).caps, ...caps}};
  const runtime = new AgentRuntime({dataRoot, agent}, host, {model});
  t.after(async () => { await runtime.close(); await fs.rm(dataRoot, {recursive: true, force: true}); });
  const thread = await runtime.create();
  return {runtime, thread, host, model, dataRoot, agent};
}

test('proposal and completion retain observations and journal facts', async t => {
  const {runtime:r, thread, host} = await setup(t, {script: [submit([click('5')]), finish('done')]});
  await r.send(thread.id, 'pay', {messageId: 'm1'}); await idle(r);
  assert.deepEqual(host.calls.map(c => c.fn), ['observe', 'interact', 'observe']);
  assert.equal(r.get(thread.id).turn.status, 'completed');
  assert.equal(r.get(thread.id).items.at(-1).text, 'done');
  assert.deepEqual(r.get(thread.id).usage, {inferences: 2, interactions: 1});
  assert.equal(r.journal.getSubmission(thread.id, 1).interactions[0].state, 'dispatched');
});
test('changeset stops at first refusal', async t => {
  const {runtime:r, thread, host} = await setup(t, {script: [submit([click('1'),click('2'),click('3')]), finish('x')], interactions: [ok(), {dispatched: false, refused: 'Stale target', error: null}]});
  await r.send(thread.id,'go'); await idle(r);
  assert.equal(host.calls.filter(c => c.fn === 'interact').length, 2);
  assert.deepEqual(r.journal.getSubmission(thread.id,1).interactions.map(i => i.state), ['dispatched','refused',null]);
});
test('invalid JSON and unknown refs reach subsequent model requests', async t => {
  const {runtime:r,thread,model} = await setup(t,{script:['not json',submit([click('99')]),finish('ok')],interactions:[{dispatched:false,refused:'Unknown reference 99'}]});
  await r.send(thread.id,'go'); await idle(r);
  assert.match(JSON.stringify(model.requests[1].messages),/INVALID_JSON/);
  assert.match(JSON.stringify(model.requests[2].messages),/Unknown reference 99/);
  assert.equal(r.get(thread.id).turn.status,'completed');
});
test('inference and interaction caps fail clearly', async t => {
  for (const [caps, script, pattern] of [[{inferences:2},['x','x','x'],/limit of 2 inferences/],[{actions:1},[submit([click('1'),click('2')])],/limit of 1 interactions/]]) {
    const {runtime:r,thread} = await setup(t,{caps,script}); await r.send(thread.id,'go'); await idle(r);
    assert.equal(r.get(thread.id).turn.status,'failed'); assert.match(r.get(thread.id).turn.error.message,pattern);
  }
});
test('endpoint failure releases input and next message works', async t => {
  const {runtime:r,thread,host} = await setup(t,{script:[Error('endpoint unreachable'),finish('ok')]});
  await r.send(thread.id,'go'); await idle(r); assert.equal(r.get(thread.id).turn.status,'failed'); assert.ok(host.released);
  await r.send(thread.id,'again'); await idle(r); assert.equal(r.get(thread.id).turn.status,'completed');
});
test('steering aborts inference, discards its proposal and reaches the next request', async t => {
  const {runtime:r,thread,model,host} = await setup(t,{script:[slow(submit([click('5')])),finish('ok')]});
  await r.send(thread.id,'Boston',{messageId:'m1'}); await until(()=>model.requests.length===1);
  await r.send(thread.id,'Cambridge',{messageId:'m2'}); await idle(r);
  assert.equal(model.aborted[0],true); assert.match(JSON.stringify(model.requests[1].messages),/Cambridge/);
  assert.equal(host.calls.filter(c=>c.fn==='interact').length,0);
  assert.equal(r.get(thread.id).items.find(i=>i.clientId==='m2').delivery,'delivered');
});
test('Stop during changeset preserves unresolved attempt, dispatches nothing further and pauses queue', async t => {
  const {runtime:r,thread,host} = await setup(t,{script:[submit(Array.from({length:20},()=>click('5')))],interactionDelay:30});
  await r.send(thread.id,'go'); await r.send(thread.id,'next',{messageId:'q1',queue:true});
  await until(()=>host.calls.filter(c=>c.fn==='interact').length>=3); await r.stop(thread.id);
  const n=host.calls.length; await sleep(80); assert.equal(host.calls.length,n);
  assert.equal(r.get(thread.id).turn.status,'interrupted'); assert.equal(r.get(thread.id).queuePaused,true);
  assert.equal(r.journal.unresolved(thread.id).length,1); assert.equal(host.stopped,1);
});
test('Stop aborts model request', async t => {
  const {runtime:r,thread,model} = await setup(t,{script:[slow(finish('never'))]});
  await r.send(thread.id,'go'); await until(()=>model.requests.length===1); await r.stop(thread.id);
  assert.equal(model.aborted[0],true); assert.equal(r.get(thread.id).turn.status,'interrupted');
});
test('repeated messageId is accepted only once', async t => {
  const {runtime:r,thread,model}=await setup(t,{script:[finish('ok')]});
  await Promise.all([r.send(thread.id,'go',{messageId:'m1'}),r.send(thread.id,'go',{messageId:'m1'})]); await idle(r);
  assert.equal(model.requests.length,1); assert.equal(r.get(thread.id).items.filter(i=>i.clientId==='m1').length,1);
});
test('queue editing and removal survive Stop without automatic execution',async t=>{
  const {runtime:r,thread,model}=await setup(t,{script:[slow(finish('a'))]});
  await r.send(thread.id,'go'); await until(()=>model.requests.length===1);
  await r.send(thread.id,'next',{messageId:'q1',queue:true}); await r.send(thread.id,'other',{messageId:'q2',queue:true});
  await r.editQueue(thread.id,'q1','edited'); await r.editQueue(thread.id,'q2',null);
  await r.stop(thread.id); await sleep(20);
  assert.deepEqual(r.get(thread.id).queue,[{id:'q1',text:'edited'}]); assert.equal(model.requests.length,1);
});
test('simultaneous chats cannot acquire browser while begin yields',async t=>{
  const {runtime:r,thread}=await setup(t,{onBegin:()=>sleep(50),script:[slow(finish('a'))]});
  const other=await r.create(); const out=await Promise.allSettled([r.send(thread.id,'one'),r.send(other.id,'two')]);
  assert.equal(out.filter(x=>x.status==='fulfilled').length,1); assert.match(out.find(x=>x.status==='rejected').reason.message,/Another chat/);
  await r.stop(r.active.threadId);
});
test('restart interrupts stored running turn without execution or replay',async t=>{
  const {runtime:r,thread,host,dataRoot,agent}=await setup(t);
  const stored=r.get(thread.id); stored.turn={id:'old',status:'running'}; stored.queue=[{id:'q',text:'later'}]; r.store.save(stored);
  const id=r.journal.openSubmission(thread.id,{snapshotId:null,mode:'direct',interactions:[click('5')]}); r.journal.intend(thread.id,id,0);
  const restarted=new AgentRuntime({dataRoot,agent},host,{model:{countTokens:async()=>1}});
  try { assert.equal(restarted.get(thread.id).turn.status,'interrupted'); assert.match(restarted.get(thread.id).turn.error.message,/restarted/); assert.equal(restarted.get(thread.id).queuePaused,true); assert.equal(host.calls.length,0); assert.equal(restarted.journal.unresolved(thread.id).length,1); }
  finally {await restarted.close();}
});
test('transport failure leaves intended action unresolved for the next request',async t=>{
  const {runtime:r,thread,model}=await setup(t,{script:[submit([click('1')]),finish('verified')],interactions:[Error('lost worker reply')]});
  await r.send(thread.id,'go'); await idle(r); assert.equal(r.get(thread.id).turn.status,'failed'); assert.equal(r.journal.unresolved(thread.id).length,1);
  await r.send(thread.id,'inspect current state'); await idle(r);
  assert.match(JSON.stringify(model.requests[1].messages),/Unresolved delivery/);
});
test('wall cap aborts in-flight inference and reports failed',async t=>{
  const {runtime:r,thread}=await setup(t,{caps:{wallSeconds:0.05},script:[slow(finish('never'))]});
  await r.send(thread.id,'go'); await idle(r); assert.equal(r.get(thread.id).turn.status,'failed'); assert.match(r.get(thread.id).turn.error.message,/seconds/);
});

test('automatic queue drain admits each item once on normal completion',async t=>{
  let release;
  const first = async () => {await new Promise(r=>{release=r;}); return finish('first');};
  const {runtime:r,thread,model}=await setup(t,{script:[first,finish('second')]});
  await r.send(thread.id,'go'); await until(()=>model.requests.length===1);
  await r.send(thread.id,'queued',{messageId:'q1',queue:true}); release();
  await until(()=>model.requests.length===2); await idle(r);
  assert.equal(r.get(thread.id).queue.length,0); assert.equal(r.get(thread.id).items.filter(i=>i.clientId==='q1').length,1);
});
test('queue is retained when another chat owns browser at drain time',async t=>{
  const {runtime:r,thread,model}=await setup(t,{script:[slow(finish('never'))]});
  const stored=r.get(thread.id); stored.queue=[{id:'q1',text:'queued'}]; stored.queuePaused=false; r.store.save(stored);
  const other=await r.create(); await r.send(other.id,'work'); await until(()=>model.requests.length===1);
  await r.drainQueue(thread.id); assert.deepEqual(r.get(thread.id).queue,[{id:'q1',text:'queued'}]);
  await r.stop(other.id);
});
test('Stop cancels a pending token-count request before generation',async t=>{
  let counting=false;
  const {runtime:r,thread,model}=await setup(t,{countTokens:async (messages,{signal})=>{counting=true; await sleep(10000,null,{signal}); return 1;}});
  await r.send(thread.id,'go'); await until(()=>counting); await r.stop(thread.id);
  assert.equal(model.requests.length,0); assert.equal(r.get(thread.id).turn.status,'interrupted');
});

test('input-release failure cannot be reported as successful completion',async t=>{
  const {runtime:r,thread,host}=await setup(t,{script:[finish('done')]});
  host.release=async()=>({errors:[{message:'key release failed'}]});
  await r.send(thread.id,'go'); await idle(r);
  assert.equal(r.get(thread.id).turn.status,'failed'); assert.match(r.get(thread.id).turn.error.message,/Input cleanup failed/);
});

test('queued instruction edited while initialization yields uses its latest text',async t=>{
  const {runtime:r,thread,model}=await setup(t,{script:[finish('done')]});
  const stored=r.get(thread.id); stored.queue=[{id:'q1',text:'old instruction'}]; stored.queuePaused=false; r.store.save(stored);
  const original=r.initialize.bind(r); let entered=false, resume;
  r.initialize=async()=>{entered=true; await new Promise(resolve=>{resume=resolve;}); return original();};
  const draining=r.drainQueue(thread.id); await until(()=>entered);
  await r.editQueue(thread.id,'q1','edited instruction'); resume(); await draining; await idle(r);
  assert.equal(r.get(thread.id).items.find(i=>i.clientId==='q1').content[0].text,'edited instruction');
  assert.match(JSON.stringify(model.requests[0].messages),/edited instruction/);
  assert.doesNotMatch(JSON.stringify(model.requests[0].messages),/old instruction/);
  r.initialize=original;
});
test('failed worker transport is stopped before browser admission is released',async t=>{
  const {runtime:r,thread,host}=await setup(t,{script:[submit([click('1')])],interactions:[Error('worker reply timed out')]});
  const other=await r.create(); let cleanupStarted=false, resume;
  host.stop=async()=>{host.stopped++; cleanupStarted=true; await new Promise(resolve=>{resume=resolve;});};
  await r.send(thread.id,'go'); await until(()=>cleanupStarted);
  assert.equal(r.active.threadId,thread.id); assert.equal(host.released,0);
  await assert.rejects(r.send(other.id,'new turn'),/Another chat/);
  resume(); await idle(r);
  assert.equal(host.stopped,1); assert.equal(host.released,1);
  assert.equal(r.get(thread.id).turn.status,'failed'); assert.equal(r.journal.unresolved(thread.id).length,1);
});

test('notes, retrieval and dropping edit context without browser actions or erasing history', async t => {
  const edit = edits => JSON.stringify({decision:'propose',intent:'Perform the requested browser step',actions:[{type:'inspect',what:'text'}],memory:edits.find(e=>e.op==='notes')?.text,evidence:edits.filter(e=>e.op!=='notes')});
  const {runtime:r, thread, model, host, dataRoot, agent} = await setup(t, { script:[
    edit([{op:'notes',text:'OLD_NOTE_SENTINEL'}, {op:'retrieve',source:'snapshot',snapshot:1}]),
    edit([{op:'notes',text:'Persistent plan'}, {op:'drop',handles:['e1']}]),
    submit([click('5')]), finish('done'),
  ]});
  const old = r.journal.recordSnapshot(thread.id, {tree:'HISTORICAL_SENTINEL',url:'http://old/',title:'old',screenshot:null});
  await r.send(thread.id, 'do the task'); await idle(r);
  assert.equal(r.get(thread.id).turn.status, 'completed');
  assert.match(JSON.stringify(model.requests[1].messages), /OLD_NOTE_SENTINEL/);
  assert.match(JSON.stringify(model.requests[1].messages), /HISTORICAL_SENTINEL/);
  assert.doesNotMatch(JSON.stringify(model.requests[2].messages), /OLD_NOTE_SENTINEL|HISTORICAL_SENTINEL/);
  const active=model.requests[2].messages.find(m=>typeof m.content==='string'&&m.content.startsWith('Active work:')).content;
  assert.match(JSON.stringify(model.requests[3].messages), /Persistent plan/);
  assert.equal(host.calls.filter(c => c.fn === 'interact').length, 1);
  assert.equal(host.calls.filter(c => c.fn === 'observe').length, 4);
  assert.equal(r.journal.getSnapshot(thread.id, old.id).tree, 'HISTORICAL_SENTINEL');
  assert.match(JSON.stringify(r.journal.transcript(thread.id)), /OLD_NOTE_SENTINEL/);
  const restarted = new AgentRuntime({dataRoot,agent},host,{model});
  try { assert.equal(restarted.journal.workspace(thread.id).notes, 'Persistent plan'); assert.deepEqual(restarted.journal.workspace(thread.id).evidence, []); }
  finally { await restarted.close(); }
});

test('canonical enabled schema is visible once and profile hash covers actual instructions', async t=>{
  const {runtime:r,thread,model}=await setup(t,{script:[finish('done')]});
  await r.send(thread.id,'inspect');await idle(r);
  const request=model.requests[0],systems=request.messages.filter(m=>m.role==='system');
  assert.equal(systems.length,1);
  const system=systems[0].content;
  assert.doesNotMatch(system,/Enabled response JSON schema/);
  assert.equal(JSON.stringify(request.schema).includes('"retrieve"'),true);
  assert.equal(r.profile().instructions,system);
  assert.equal(thread.profileHash,createHash('sha256').update(system+JSON.stringify(r.responseSchema)).digest('hex'));
  const saved=JSON.parse(await fs.readFile(path.join(thread.workspace,'profile.json'),'utf8'));
  assert.equal(saved.manifest.profileHash,thread.profileHash);
});

test('identical notes keep their revision and retain both durable attempts', async t=>{
  const notes=JSON.stringify({decision:'propose',intent:'Perform the requested browser step',actions:[{type:'inspect',what:'text'}],memory:'Persistent fact'});
  const {runtime:r,thread,model}=await setup(t,{script:[notes,notes,finish('done')]});
  await r.send(thread.id,'record a fact');await idle(r);
  assert.equal(r.journal.workspace(thread.id).revision,1);
  const transcript=r.journal.transcript(thread.id);
  assert.equal(transcript.filter(e=>e.kind==='response'&&e.text===notes).length,2);
  assert.ok(transcript.some(e=>e.kind==='results'&&e.lines.some(line=>line.startsWith('Working notes unchanged'))));
  assert.match(JSON.stringify(model.requests[2].messages),/Persistent fact/);
});

test('transport retry discards the failed inference and recaptures the page', async t => {
  const error = Object.assign(Error('connection lost'), {code:'NETWORK'});
  const {runtime:r, thread, host, model} = await setup(t, { script:[error,finish('recovered')]});
  let readiness = 0; model.ready = async () => { readiness++; return true; };
  await r.send(thread.id,'go'); await idle(r);
  assert.equal(r.get(thread.id).turn.status, 'completed');
  assert.equal(readiness, 1); assert.equal(host.calls.filter(c => c.fn === 'observe').length, 2);
  assert.match(JSON.stringify(model.requests[1].messages), /partial output was discarded/);
  assert.equal(host.calls.filter(c => c.fn === 'interact').length, 0);
});

test('transport retry is bounded and never replays an unsettled dispatch', async t => {
  const failure = () => Object.assign(Error('connection lost'), {code:'NETWORK'});
  const {runtime:r, thread, model} = await setup(t, {script:[failure(), failure(), failure(), finish('never')]});
  await r.send(thread.id,'go'); await idle(r);
  assert.equal(model.requests.length, 3); assert.equal(r.get(thread.id).turn.status, 'failed');
  const id = r.journal.openSubmission(thread.id,{snapshotId:null,mode:'direct',interactions:[click('5')]}); r.journal.intend(thread.id,id,0);
  model.requests.length = 0;
  await r.send(thread.id,'check'); await idle(r);
  assert.equal(model.requests.length, 1); assert.equal(r.journal.unresolved(thread.id).length, 1);
});

test('lost dispatch reply quiesces once before capturing the changed reality', async t => {
  const {runtime:r,thread,host,model}=await setup(t,{script:[submit([click('5')])],interactions:[Error('lost worker reply')]});
  const agent=host.agent.bind(host),sequence=[];let changed=false;
  host.agent=async(run,request)=>{
    if(request.fn==='interact'){changed=true;sequence.push('effect');}
    const result=await agent(run,request);
    if(request.fn==='observe'){sequence.push(changed?'observe-after':'observe-before');result.value.tree=changed?'Effect is visible after lost reply':'Before effect';}
    return result;
  };
  host.stop=async()=>{host.stopped++;sequence.push('stop');};
  host.release=async()=>{host.released++;sequence.push('release');};
  await r.send(thread.id,'perform the effect');await idle(r);
  assert.equal(r.get(thread.id).turn.status,'failed');
  assert.deepEqual(sequence,['observe-before','effect','stop','observe-after','release']);
  assert.equal(r.journal.getSnapshot(thread.id,2).tree,'Effect is visible after lost reply');
  assert.equal(r.journal.unresolved(thread.id).length,1);
  assert.equal(model.requests.length,1,'An uncertain dispatch was automatically reconsidered');
  assert.equal(host.stopped,1);
});

test('canonical working profile initializes without contacting browser or model', async t => {
  const settings = JSON.parse(await fs.readFile(new URL('../working/profile.json', import.meta.url), 'utf8'));
  const {runtime, host, model} = await setup(t, {settings});
  assert.match(runtime.instructions, /first run in an isolated clone/);
  assert.deepEqual(host.calls, []);
  assert.deepEqual(model.requests, []);
});

test('working agent presents live and prepared views before a separately reviewed acceptance', async t => {
  const {WorkingAttempt}=await import('../working/attempt.mjs');
  let a,reviewView,effects=0;
  const {runtime:r,thread,host,model}=await setup(t,{script:[
    submit([click('5')],'working'),
    ()=>JSON.stringify({decision:'observe'}),
    request=>{
      const text=JSON.stringify(request.messages);assert.match(text,/View: LIVE/);assert.match(text,/View: CLONE/);assert.match(text,/animated live/);assert.match(text,/prepared form/);
      assert.equal(request.messages.flatMap(m=>Array.isArray(m.content)?m.content:[]).filter(p=>p.type==='image_url').length,2);
      assert.equal(effects,0);assert(a.working,'remaining reset in review response must be discarded');
      return JSON.stringify({decision:'accept'});
    },finish('Verified actual result'),
  ]});
  const raw=host.agent.bind(host);let run;
  a=new WorkingAttempt({live:{checkpoint:async()=>({identity:'tab'}),review:async()=>({identity:'tab'}),owns:async()=>true,replay:async()=>{effects++;return {replayed:1};}},createWorking:async()=>({trace:[],execute:async()=>({value:ok()}),close:async()=>{}})});
  host.agent=async(current,request)=>{run=current;if(request.fn==='observe'&&reviewView)return reviewView;if(request.fn==='interact')return a.execute(request);return raw(current,request);};
  host.workingStatus=async()=>a.status();
  host.workingReview=async(current,revision)=>{await a.review(revision);reviewView=await raw(current,{fn:'observe'});reviewView.value.tree='animated live';reviewView.prepared={...reviewView,value:{...reviewView.value,tree:'prepared form'}};return a.status().review;};
  host.workingAccept=async(current,revision,token)=>{const result=await a.accept(revision,token,current.controller.signal);reviewView=null;return result;};
  host.workingReset=async()=>{reviewView=null;return a.reset();};
  await r.send(thread.id,'Prepare, review both views, then accept');await idle(r);
  assert.equal(r.get(thread.id).turn.status,'completed',JSON.stringify(r.get(thread.id).turn));assert.equal(effects,1);assert.equal(model.requests.length,4);
  assert.equal(host.calls.filter(c=>c.fn==='check_snapshot').length,0,'working-copy mode must not use the old global freshness gate');
  assert.equal(r.journal.getSnapshot(thread.id,3).tree,'prepared form');
  assert.equal(r.journal.getSnapshot(thread.id,4).meta.preparedSnapshotId,3);
  assert(r.journal.getSnapshot(thread.id,5));
  assert.match(JSON.stringify(model.requests[2].messages),/REVIEW:/);
  assert.doesNotMatch(JSON.stringify(model.requests[2].messages),/Working attempt resolved/);
  assert.match(JSON.stringify(model.requests[3].messages),/accept/);
});

test('model acceptance uses the displayed review, never a newer token or revision',async t=>{
 for(const change of ['token','revision'])await t.test(change,async t=>{
  const decision=op=>JSON.stringify({decision:op==='review'?'observe':op});
  let status={state:'prepared',view:'working',revision:1,review:null},effects=0;
  const received=[];
  const {runtime:r,thread,host,model}=await setup(t,{script:[
   decision('review'),()=>{if(change==='token')status.review.token='newer';else status.revision=2;return decision('accept');},decision('discard'),finish('The stale acceptance was refused'),
  ]});
  host.workingStatus=async()=>status;
  host.workingReview=async(_run,revision)=>{assert.equal(revision,1);status={...status,view:'review',review:{token:'displayed',revision:1}};return status.review;};
  host.workingAccept=async(_run,revision,token)=>{received.push({revision,token});if(revision!==status.revision||token!==status.review.token)throw Error('stale displayed review');effects++;return {};};
  host.workingReset=async()=>status={state:'empty',view:'live',revision:3,review:null};
  await r.send(thread.id,'Review then accept the current draft');await idle(r);
  assert.equal(r.get(thread.id).turn.status,'completed');assert.equal(effects,0);
  assert.deepEqual(received,[{revision:1,token:'displayed'}]);
  assert.match(JSON.stringify(model.requests[2].messages),/stale displayed review/);
 });
});

test('bare accept without a displayed live review never reaches replay',async t=>{
 const decision=op=>JSON.stringify({decision:op==='review'?'observe':op});let state='prepared',accepts=0;
 const {runtime:r,thread,host,model}=await setup(t,{script:[decision('accept'),decision('discard'),finish('No unreviewed action executed')]});
 host.workingStatus=async()=>({state,view:state==='prepared'?'working':'live',revision:1,review:null});
 host.workingAccept=async()=>{accepts++;return {};};host.workingReset=async()=>{state='empty';return {state};};
 await r.send(thread.id,'Accept');await idle(r);
 assert.equal(accepts,0);assert.equal(r.get(thread.id).turn.status,'completed');
 assert.match(JSON.stringify(model.requests[1].messages),/current live view is already supplied|Paired review unavailable/);
});

test('working inspection replaces current state, retains its result, and cannot bypass pending work',async t=>{
 const {WorkingAttempt}=await import('../working/attempt.mjs');let a,observations=0;
 const {runtime:r,thread,host,model}=await setup(t,{script:[
  submit([{type:'inspect',what:'text'}]),
  request=>{const text=JSON.stringify(request.messages);assert.match(text,/AFTER_INSPECTION/);assert.match(text,/INSPECTION_RESULT/);assert.doesNotMatch(text,/OLD_ACTIVE_WORK/);return finish('Premature');},
  request=>{assert.match(JSON.stringify(request.messages),/PENDING_BATCH|Paired review unavailable/);return JSON.stringify({decision:'discard'});},finish('Verified and discarded inspection'),
 ]});
 const raw=host.agent.bind(host);
 a=new WorkingAttempt({live:{checkpoint:async()=>({identity:'tab'})},createWorking:async()=>({trace:[],execute:async()=>({value:{lines:['INSPECTION_RESULT']},output:''}),close:async()=>{}})});
 host.agent=async(run,request)=>{if(request.fn==='inspect')return a.execute(request);const result=await raw(run,request);if(request.fn==='observe'){result.value.tree=++observations===1?'BEFORE_INSPECTION':'AFTER_INSPECTION';}return result;};
 host.workingStatus=async()=>a.status();host.workingReset=async()=>a.reset();
 await r.send(thread.id,'Inspect and verify');await idle(r);
 assert.equal(r.get(thread.id).turn.status,'completed');assert.equal(model.requests.length,4);
 assert.equal(r.get(thread.id).items.filter(x=>x.type==='agentMessage'&&x.text==='Premature').length,0);
 assert.match(JSON.stringify(r.journal.transcript(thread.id)),/inspect/,'Actions stay archived');
});

test('returned code exception preserves the working attempt and reaches model recovery',async t=>{
 let pending=false,executions=0,resets=0;
 const {runtime:r,thread,host,model}=await setup(t,{script:[
  submit([{type:'code',code:'change_copy(); raise TypeError("bad assumption")'}],'working'),
  request=>{assert.match(JSON.stringify(request.messages),/TypeError: bad assumption/);return JSON.stringify({decision:'discard'});},finish('Discarded the partially executed draft'),
 ]});
 host.execute=async()=>{pending=true;executions++;return {output:'Partial working result',error:'TypeError: bad assumption'};};
 host.workingStatus=async()=>({state:pending?'prepared':'empty',view:pending?'working':'live',preparedCalls:pending?[{code:'change_copy(); raise TypeError("bad assumption")',outcome:'TypeError: bad assumption'}]:[]});
 host.workingReset=async()=>{pending=false;resets++;return {state:'empty'};};
 await r.send(thread.id,'Handle a code error without replaying it');await idle(r);
 assert.equal(r.get(thread.id).turn.status,'completed');assert.equal(executions,1);assert.equal(resets,1);
 assert.equal(r.journal.getSubmission(thread.id,1).interactions[0].state,'failed');assert.equal(r.journal.unresolved(thread.id).length,0);
});
test('working inspections and other browser calls execute in one ordered batch before review',async t=>{
 let pending=false;const executed=[];
 const {runtime:r,thread,host}=await setup(t,{script:[
  submit([{type:'inspect',what:'text'},{type:'scroll',dy:800}],'working'),
  request=>{const text=JSON.stringify(request.messages);assert.doesNotMatch(text,/notExecuted/);assert.match(text,/scrolled|800/);return JSON.stringify({decision:'discard'});},finish('Read and discarded the prepared batch'),
 ]});
 const agent=host.agent.bind(host);host.agent=async(run,request)=>{if(['interact','inspect'].includes(request.fn)){executed.push(request.fn);pending=true;}return agent(run,request);};
 host.workingStatus=async()=>({state:pending?'prepared':'empty',view:pending?'working':'live',preparedCalls:pending?[{fn:'inspect'},{type:'scroll',dy:800}]:[]});
 host.workingReset=async()=>{pending=false;return {};};
 await r.send(thread.id,'Inspect and scroll in the working copy');await idle(r);
 assert.deepEqual(executed,['inspect','interact']);assert.equal(r.get(thread.id).turn.status,'completed');
 assert.deepEqual(r.journal.getSubmission(thread.id,1).interactions.map(x=>x.state),['dispatched','dispatched']);
});
// Only the host's provenance stamp says where and when a view was captured;
// the guest's meta (shapeable by model code in the copy) may claim anything.

// The production VM host over a real WorkingAttempt, its execution journal and
// replay, with fake browsers: live views and replies come from `browser.live`
// and `browser.reply`; the copy's views and call results from `browser.copy`.
async function vmSetup(t,{script=[],settings={},caps={}}={}){
 const {vmHost}=await import('../working/vm/host.mjs');
 const {WorkingAttempt}=await import('../working/attempt.mjs');
 const {replayTrace,ReplayBindings,WAIT}=await import('../working/trace.mjs');
 const {executionJournal,readExecutionEvidence}=await import('../working/journal.mjs');
 const directory=await fs.mkdtemp(path.join(os.tmpdir(),'agent-vm-'));t.after(()=>fs.rm(directory,{recursive:true,force:true}));
 const file=path.join(directory,'attempts.jsonl'),journal=executionJournal(file),records=[];
 // browser.owns: whether acceptance still owns the reviewed document; browser.target: the live tab;
 // copy.waitCalls: indices of the copy's calls recorded as a reviewed timed wait; copy.throwOn: a call whose transport is lost.
 const browser={live:'Live page',loader:'L1',target:'tab',owns:true,copy:{tree:'Prepared page',meta:{},outcome:'prepared',result:{}},reply:()=>({}),replayTimeoutMs:60000};
 const view=(tree,loaderId,meta={})=>({images:[{data:png.toString('base64')}],value:{tree,url:'http://fixture/',title:'fixture',targetId:browser.target,imageId:'image',unstable:false,meta,binding:{targetId:browser.target,documents:[{id:'top',loaderId}]}}});
 const attempt=new WorkingAttempt({cleanupTimeoutMs:200,record:async event=>{records.push(structuredClone(event));await journal(event);},
  live:{checkpoint:async()=>({identity:{targetId:browser.target,loaderId:browser.loader}}),owns:async()=>browser.owns,
   review:async working=>{if(browser.reviewDelay)await sleep(browser.reviewDelay);return {identity:{targetId:browser.target,loaderId:browser.loader},current:view(browser.live,browser.loader),prepared:await working.execute({fn:'observe'})};},
   // Reading the live document takes time, so a later observation is strictly later.
   identity:async()=>{await sleep(3);return {targetId:browser.target,loaderId:browser.loader};},
   replay:(trace,working,options)=>replayTrace(trace,{...options,timeoutMs:browser.replayTimeoutMs,cleanupMs:5,initialBindings:new ReplayBindings(),connect:async()=>({send:async(method,params)=>browser.reply(params),close:async()=>{}})})},
  createWorking:async()=>{let calls=0;const working={trace:[],close:async()=>{},async execute(request){
   if(request.fn==='observe')return view(browser.copy.tree,'copy-document',browser.copy.meta);
   const i=working.trace.length,call=calls++;
   if(browser.copy.waitCalls?.has(call))working.trace.push({connection:'wait',method:WAIT,params:{milliseconds:5},started:i*2+1,finished:i*2+2,replied:true,result:{}});
   else working.trace.push({connection:1,method:'Runtime.evaluate',params:{expression:String(i)},started:i*2+1,finished:i*2+2,replied:true,result:structuredClone(browser.copy.result),...(i>=(browser.copy.lostFrom??Infinity)?{afterLoss:true}:{})});
   if(browser.copy.throwOn===call)throw Error('worker transport lost');
   return request.code?{output:browser.copy.outcome}:{value:{dispatched:true,error:null,detail:browser.copy.outcome}};
  }};return working;}});
 const host=await vmHost({request:async()=>view(browser.live,browser.loader)},{directory,createPair:async()=>({attempt,close:async()=>{},
  executionEvidence:async(id,step)=>{if(!attempt.receipts.some(r=>r.attempt===id))throw Error('Unknown execution receipt');return readExecutionEvidence(file,id,step);}})});
 const {runtime,thread,model,dataRoot,agent}=await setup(t,{script,caps,settings,host});
 return {runtime,thread,model,host,attempt,browser,records,file,dataRoot,agent};
}
const decide=(operation)=>JSON.stringify(['accept','discard','review'].includes(operation.op)?{decision:operation.op==='review'?'observe':operation.op}:operation.op==='notes'?{decision:'edit',memory:operation.text}:{decision:'edit',evidence:[operation]});
const observations=request=>[...JSON.stringify(request.messages).matchAll(/Observation (\d+) ·/g)].map(m=>Number(m[1]));

const currentText=request=>request.messages.find(m=>typeof m.content==='string'&&m.content.startsWith('Active work:')).content;

test('O17 end to end: the live receipt shows the live 409 reply; the copy\'s 200 only under its own heading',async t=>{
 let text;
 const {runtime:r,thread,browser}=await vmSetup(t,{script:[
  ()=>{browser.copy={tree:'Saved (offline)',meta:{},outcome:'{"ok":true,"status":200}',result:{result:{type:'object',value:{ok:true,status:200}}}};
   browser.reply=()=>({result:{type:'object',value:{ok:false,status:409}}});return submit([{type:'script',code:'save()'}],'working');},
  decide({op:'accept'}),request=>{text=currentText(request);return finish('The save was rejected with 409');},
 ]});
 await r.send(thread.id,'Save the draft');await idle(r);
 const lines=text.split('\n'),live=lines.find(l=>l.startsWith('Latest LIVE execution receipt')),copy=lines.find(l=>l.includes('"status":200'));
 // The attempt id is random: look for the copy's status field, not any "200".
 assert.match(live,/"status":409/);assert.doesNotMatch(live,/\\"status\\":200/);
 assert.match(copy,/"status":200/);
});

test('afterLoss is stated once at review and kept on the receipt; older receipts are retrievable by attempt',async t=>{
 const legend='afterLoss: prepared after the copy lost a server response, so not previewed against its real starting point.';let review,receipt,first;
 const {runtime:r,thread,browser,attempt}=await vmSetup(t,{script:[
  submit([click('1')],'working'),decide({op:'accept'}),
  ()=>{first=attempt.receipts.at(-1).attempt;browser.copy.lostFrom=1;return submit([click('5'),click('6')],'working');},
  request=>{review=currentText(request);return decide({op:'accept'});},
  request=>{receipt=currentText(request);return decide({op:'retrieve',source:'execution',attempt:first});},
  request=>{const parts=request.messages.find(m=>Array.isArray(m.content)&&m.content[0]?.text?.startsWith('Evidence:')).content,evidence=JSON.parse(parts[parts.findIndex(p=>p.text==='Evidence e1: execution')+1].text);
   assert.deepEqual([evidence.receipt.attempt,evidence.receipt.outcome,evidence.receipt.issued],[first,'all_sent','1 of 1']);assert.deepEqual(evidence.acceptedCalls,[{type:'click',ref:'1'}]);return finish('done');},
 ]});
 await r.send(thread.id,'Prepare two clicks');await idle(r);
 assert.equal(r.get(thread.id).turn.status,'completed',JSON.stringify(r.get(thread.id).turn));
 assert.match(review,/afterLoss/);
 assert.match(receipt,/afterLoss/);assert.match(receipt,/"step":1,"call":1,"delivery":"acknowledged","afterLoss":true/);
 assert.equal(attempt.receipts.at(-1).result.steps.at(-1).afterLoss,true);
});

test('a preparation left open by a failed turn is discarded with the turn\'s ending, not as Stop',async t=>{
 const {runtime:r,thread,records}=await vmSetup(t,{caps:{inferences:2},script:[submit([click('5')],'working'),decide({op:'notes',text:'still deciding'})]});
 await r.send(thread.id,'Prepare only');await idle(r);
 assert.equal(r.get(thread.id).turn.status,'failed');
 assert.deepEqual(records.filter(e=>e.kind==='discarded').map(e=>e.cause),['turn failed: Reached the limit of 2 inferences']);
 assert.deepEqual(r.get(thread.id).turn.executions,[]);
});

test('a turn interrupted by a restart gets its ledger when the runtime starts again',async t=>{
 let executed;
 const {runtime:r,thread,attempt,host,dataRoot,agent}=await vmSetup(t,{script:[submit([click('5')],'working'),decide({op:'accept'}),request=>{executed=attempt.receipts.at(-1).attempt;return finish('done');}]});
 await r.send(thread.id,'Save');await idle(r);
 const stored=r.get(thread.id);stored.turn={id:'crashed',status:'running'};r.store.save(stored);
 const restarted=new AgentRuntime({dataRoot,agent},host,{model:{countTokens:async()=>1}});
 try{
  assert.equal(restarted.get(thread.id).turn.status,'interrupted');await restarted.initialize();
  assert.deepEqual(restarted.get(thread.id).turn.executions,[{attempt:executed,outcome:'all_sent',issued:1,total:1}]);
  assert.equal(restarted.journal.transcript(thread.id).filter(e=>e.kind==='ledger').at(-1).turnId,'crashed');
 }finally{await restarted.close();}
});

// Review fixes (phase C review).

test('review M4: stops the loop starts record the turn\'s real ending, and no copy is made just to observe',async t=>{
 const {runtime:r,thread,records,browser}=await vmSetup(t,{script:[()=>{browser.copy.throwOn=0;return submit([{type:'code',code:'print(1)'}],'working');}]});
 await r.send(thread.id,'Prepare');await idle(r);
 assert.deepEqual([r.get(thread.id).turn.status,r.get(thread.id).turn.error?.message],['failed','worker transport lost']);
 assert.deepEqual(records.filter(e=>e.kind==='discarded').map(e=>e.cause),['turn failed: worker transport lost']);
 assert.equal(records.filter(e=>e.kind==='prepared').length,1,'a copy was prepared only to observe');
});

test('steering during capture preserves the draft for the model to discard',async t=>{
 const {runtime:r,thread,records,browser}=await vmSetup(t,{script:[()=>{browser.reviewDelay=150;return submit([click('5')],'working');},request=>{assert.match(JSON.stringify(request.messages),/Actually, do something else/);assert.match(currentText(request),/REVIEW/);return decide({op:'discard'});},finish('ok')]});
 await r.send(thread.id,'Prepare a click');
 await until(()=>records.some(e=>e.kind==='working-call'));await sleep(40);await r.send(thread.id,'Actually, do something else');
 await idle(r);
 assert.equal(r.get(thread.id).turn.status,'completed');
 assert.equal(records.filter(e=>e.kind==='discarded').length,0);
 assert.equal(records.filter(e=>e.kind==='reset').length,1);
 assert.equal(records.filter(e=>e.kind==='accept-intent').length,0);
});

test('discard closes the clone without delivering any prepared operations', async t => {
 const {runtime,thread,attempt,browser}=await vmSetup(t,{script:[
  submit([click('1')]),decide({op:'discard'}),finish('Discarded the draft.')]});
 browser.reply=()=>assert.fail('discard dispatched a live operation');
 await runtime.send(thread.id,'Prepare then discard');await idle(runtime);
 assert.equal(runtime.get(thread.id).turn.status,'completed');
 assert.equal(attempt.receipts.length,0);
 assert.equal(attempt.working,null);
});

test('clone-first model reviews, observes a stopped live batch, and prepares a recovery', async t => {
  const sent = [];
  const decision = op => decide({op});
  const {runtime, thread, browser, attempt} = await vmSetup(t, {script: [
    submit([click('1'), click('2'), click('3')]),
    request => {
      const parts = request.messages.flatMap(message => Array.isArray(message.content) ? message.content : []);
      assert.equal(parts.filter(part => part.type === 'image_url').length, 2);
      assert.match(JSON.stringify(request.messages), /Latest proposal/);
      assert.equal(attempt.status().reviewedOperations.length, 3);
      assert.deepEqual(sent, []);
      // An asynchronous change to the copy after review cannot add a live action.
      attempt.working.trace.push({...attempt.working.trace[0], params:{expression:'extra'}});
      return decision('accept');
    },
    request => {
      assert.match(JSON.stringify(request.messages), /Live needs a corrected value/);
      const receipt = attempt.status().receipts.at(-1);
      assert.equal(receipt.total, 3);
      assert.equal(receipt.acknowledged, 2);
      assert.deepEqual(receipt.neverIssuedSteps, [2]);
      return submit([click('4')]);
    },
    () => decision('accept'),
    request => {
      assert.match(JSON.stringify(request.messages), /Live correction saved/);
      return finish('The live page confirmed the correction.');
    },
  ]});
  browser.reply = ({expression}) => {
    sent.push(expression);
    if (sent.length === 2) {
      browser.live = 'Live needs a corrected value';
      return {replayProtocolError:'Rejected by live fixture'};
    }
    if (sent.length === 3) browser.live = 'Live correction saved';
    return {};
  };
  await runtime.send(thread.id, 'Save the corrected value');
  await idle(runtime);
  assert.equal(runtime.get(thread.id).turn.status, 'completed', JSON.stringify(runtime.get(thread.id).turn));
  assert.deepEqual(sent, ['0', '1', '0']);
  assert.equal(attempt.status().receipts.length, 2);
});

test('accept can edit notes without changing the frozen trace; evidence errors remain visible',async t=>{
 const {runtime:r,thread,attempt,model}=await vmSetup(t,{script:[
  submit([click('5')]),JSON.stringify({decision:'accept',memory:'Awaiting actual confirmation',evidence:[{op:'retrieve',source:'snapshot',snapshot:9999}]}),
  request=>{assert.match(JSON.stringify(request.messages),/Awaiting actual confirmation/);assert.match(JSON.stringify(request.messages),/Workspace edit error/);return finish('Checked live');},
 ]});
 await r.send(thread.id,'Click and verify');await idle(r);
 assert.equal(r.get(thread.id).turn.status,'completed');assert.equal(attempt.receipts.length,1);
 assert.deepEqual(attempt.receipts[0].calls,[{type:'click',ref:'5'}]);assert.equal(model.requests.length,3);
});

test('output truncation never executes partial decisions and lets the model correct within its cap',async t=>{
 const partial=Object.assign(Error('output length'),{code:'INCOMPLETE',response:{text:submit([click('5')]),finishReason:'length',done:true}});
 const {runtime:r,thread,host,model}=await setup(t,{script:[partial,finish('No action was needed')]});
 await r.send(thread.id,'Inspect only');await idle(r);
 assert.equal(r.get(thread.id).turn.status,'completed');
 assert.equal(host.calls.filter(c=>c.fn==='interact').length,0);
 assert.match(JSON.stringify(model.requests[1].messages),/OUTPUT_LIMIT|None of it was executed/);
 assert.equal(r.get(thread.id).usage.inferences,2);
});

test('truncated acceptance leaves review pending until a complete decision',async t=>{
 const partial=Object.assign(Error('output length'),{code:'INCOMPLETE',response:{text:JSON.stringify({decision:'accept'}),finishReason:'length',done:true}});
 const {runtime:r,thread,attempt,model}=await vmSetup(t,{script:[submit([click('5')]),partial,decide({op:'discard'}),finish('Discarded')]});
 await r.send(thread.id,'Prepare and inspect');await idle(r);
 assert.equal(r.get(thread.id).turn.status,'completed');
 assert.equal(attempt.receipts.length,0);
 assert.match(JSON.stringify(model.requests[2].messages),/REVIEW:/);
 assert.match(JSON.stringify(model.requests[2].messages),/None of it was executed/);
});

test('truncated responses remain bounded by the inference cap',async t=>{
 const partial=Object.assign(Error('output length'),{code:'INCOMPLETE',response:{text:'{',finishReason:'length',done:true}});
 const {runtime:r,thread,host}=await setup(t,{script:[partial,partial,partial],caps:{inferences:2}});
 await r.send(thread.id,'Act');await idle(r);
 assert.equal(r.get(thread.id).turn.status,'failed');
 assert.match(r.get(thread.id).turn.error.message,/limit of 2 inferences/);
 assert.equal(host.calls.filter(c=>c.fn==='interact').length,0);
});

test('standalone workspace edit retrieves evidence without a browser call or new observation',async t=>{
 const {runtime:r,thread,host,model}=await setup(t,{script:[
  JSON.stringify({decision:'edit',memory:'Observed Pay button in observation 1.',evidence:[{op:'retrieve',source:'snapshot',snapshot:1}]}),
  request=>{assert.match(JSON.stringify(request.messages),/Observed Pay button/);assert.match(JSON.stringify(request.messages),/Evidence e1: snapshot/);return finish('Read the existing evidence');},
 ]});
 await r.send(thread.id,'Inspect the existing observation');await idle(r);
 assert.equal(r.get(thread.id).turn.status,'completed');assert.deepEqual(host.calls.map(x=>x.fn),['observe']);
 assert.deepEqual(r.get(thread.id).usage,{inferences:2,interactions:0});assert.equal(r.journal.latestSubmission(thread.id),null);
 assert.equal(model.requests.length,2);
});

test('workspace edit during review preserves the same reviewed batch and token',async t=>{
 let review;const {runtime:r,thread,attempt,browser,records}=await vmSetup(t,{script:[
  submit([click('1')]),
  ()=>{review=structuredClone(attempt.status().review);return JSON.stringify({decision:'edit',memory:'Check the source before accepting.',evidence:[{op:'retrieve',source:'snapshot',snapshot:1}]});},
  request=>{assert.deepEqual(attempt.status().review,review);assert.match(JSON.stringify(request.messages),/Evidence e1: snapshot/);assert.equal(records.filter(x=>x.kind==='accept-intent').length,0);return decide({op:'accept'});},
  finish('Reviewed and executed'),
 ]});
 let sent=0;browser.reply=()=>{sent++;return {}};await r.send(thread.id,'Prepare and check evidence before accepting');await idle(r);
 assert.equal(r.get(thread.id).turn.status,'completed',JSON.stringify(r.get(thread.id).turn));assert.equal(sent,1);
 assert.equal(records.filter(x=>x.kind==='review').length,1);assert.equal(records.filter(x=>x.kind==='accept-intent').length,1);
});

test('workspace-only loops stay within the inference cap and never dispatch browser input',async t=>{
 const edit=JSON.stringify({decision:'edit',memory:'Still considering'});
 const {runtime:r,thread,host}=await setup(t,{script:[edit,edit,edit],caps:{inferences:2}});
 await r.send(thread.id,'Think');await idle(r);assert.equal(r.get(thread.id).turn.status,'failed');assert.match(r.get(thread.id).turn.error.message,/limit of 2 inferences/);
 assert.deepEqual(host.calls.map(x=>x.fn),['observe']);
});

test('dropping already absent evidence is an idempotent workspace edit',async t=>{
 const {runtime:r,thread,model,host}=await setup(t,{script:[JSON.stringify({decision:'edit',evidence:[{op:'drop',handles:['e1']}]}),finish('done')]});
 await r.send(thread.id,'Forget old evidence');await idle(r);
 assert.equal(r.get(thread.id).turn.status,'completed');assert.deepEqual(r.journal.workspace(thread.id).evidence,[]);
 assert.doesNotMatch(JSON.stringify(model.requests[1].messages),/Workspace edit error/);assert.equal(host.calls.filter(c=>c.fn==='observe').length,1);
});


test('new instruction can retain a valid pending proposal; old inference cannot accept it',async t=>{
 let token;
 const {runtime:r,thread,model,attempt,records}=await vmSetup(t,{script:[
  submit([click('5')]),
  request=>{token=attempt.status().review.token;return slow(decide({op:'accept'}))(request);},
  request=>{assert.match(JSON.stringify(request.messages),/Keep the click/);assert.match(currentText(request),/REVIEW/);assert.equal(attempt.status().review.token,token);assert.equal(records.filter(e=>e.kind==='reset').length,0);return decide({op:'accept'});},
  finish('done')
 ]});
 await r.send(thread.id,'Prepare a click');await until(()=>model.requests.length===2);await r.send(thread.id,'Keep the click; describe the outcome briefly.');await idle(r);
 assert.equal(model.aborted[1],true);assert.equal(r.get(thread.id).turn.status,'completed');assert.equal(attempt.receipts.length,1);assert.equal(records.filter(e=>e.kind==='reset').length,0);
});

test('steering while acceptance fetches status cannot authorize the old response',async t=>{
 const {runtime:r,thread,host,records}=await vmSetup(t,{script:[submit([click('5')]),decide({op:'accept'}),decide({op:'discard'}),finish('done')]});
 const status=host.workingStatus.bind(host);let update=false;
 host.workingStatus=async()=>{const result=await status();if(!update&&r.get(thread.id).items.some(i=>i.type==='dynamicToolCall'&&i.tool==='accept'&&i.status==='inProgress')){update=true;await r.send(thread.id,'Cancel that click.');}return result;};
 await r.send(thread.id,'Prepare a click');await idle(r);assert.equal(update,true);assert.equal(r.get(thread.id).turn.status,'completed');assert.equal(records.filter(e=>e.kind==='replay-intent').length,0);assert.equal(records.filter(e=>e.kind==='reset').length,1);
});

test('a new instruction during live replay stops remaining operations and preserves delivered facts',async t=>{
 let deliveries=0;
 const {runtime:r,thread,browser,attempt}=await vmSetup(t,{script:[submit([click('1'),click('2')]),decide({op:'accept'}),request=>{assert.match(JSON.stringify(request.messages),/Stop the remaining clicks/);return finish('Only the first click was delivered.');}]});
 browser.reply=async()=>{deliveries++;await r.send(thread.id,'Stop the remaining clicks.');return {};};
 await r.send(thread.id,'Click twice');await idle(r);assert.equal(r.get(thread.id).turn.status,'completed');assert.equal(deliveries,1);assert.equal(attempt.receipts.length,1);assert.equal(attempt.receipts[0].issued,1);
});
