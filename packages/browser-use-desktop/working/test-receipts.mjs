// Execution receipts are durable facts, separate from the attempt that made
// them: one receipt per execution, rebuilt from the plan, intents and results
// recorded under its attempt id, whatever was appended later.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {replayTrace,ReplayBindings} from './trace.mjs';
import {WorkingAttempt} from './attempt.mjs';
import {executionJournal,foldExecution,applyRecovery,readExecutionEvidence} from './journal.mjs';
import {EventEmitter} from 'node:events';
import {OfflineNetwork} from './vm/offline-network.mjs';

const step=(index,method='Runtime.evaluate')=>({index,method});
const intent=(attempt,index,method='Runtime.evaluate')=>({kind:'replay-intent',attempt,index,method});
const result=(attempt,index,extra={})=>({kind:'replay-result',attempt,index,method:'Runtime.evaluate',result:{},...extra});
const execution=(attempt,total,{planned=true,calls=[{code:'save()'}]}={})=>[
 {kind:'prepared',attempt},
 {kind:'accept-intent',attempt,planned,preparedCalls:calls},
 ...(planned?[{kind:'replay-plan',attempt,total,steps:Array.from({length:total},(_,i)=>step(i))}]:[]),
];
const recoverExecution=(events,attempt)=>applyRecovery(attempt,foldExecution(events));
const recover=events=>recoverExecution(events,new WorkingAttempt({}));
const readRecords=async file=>(await fs.readFile(file,'utf8')).trim().split('\n').map(JSON.parse);
const receipt=(attempt,id)=>attempt.receipts.find(r=>r.attempt===id);
const temporary=async fn=>{const dir=await fs.mkdtemp(path.join(os.tmpdir(),'receipts-'));try{return await fn(dir);}finally{await fs.rm(dir,{recursive:true,force:true});}};
const entry=(i,extra={})=>({connection:1,method:'Runtime.evaluate',params:{expression:String(i)},started:i*10+1,finished:i*10+2,replied:true,result:{},...extra});

test('R1: a crash-interrupted execution keeps its receipt after reset and another restart',()=>temporary(async dir=>{
 const file=path.join(dir,'attempts.jsonl'),record=executionJournal(file);
 for(const event of [...execution('A',2),intent('A',0),result('A',0,{result:{value:'saved live'}}),intent('A',1)])await record(event);
 // First restart: the interrupted execution is recovered without retrying anything.
 const first=recoverExecution(await readRecords(file),new WorkingAttempt({record}));
 assert.equal(receipt(first,'A').outcome,'uncertain');assert.equal(first.state,'empty');
 // The operator observes live and resets: the receipt must outlive that decision.
 await new Promise(r=>setTimeout(r,5));await first.reset();
 const second=recoverExecution(await readRecords(file),new WorkingAttempt({}));
 const kept=receipt(second,'A');
 assert(kept,'the receipt disappeared after reset and restart');
 assert.equal(kept.outcome,'uncertain');assert.equal(kept.recovered,true);assert.deepEqual(kept.uncertainSteps,[1]);
 assert.equal(second.state,'empty','the reset decision still holds');
 // Evidence lookups find the recovered execution's actual live reply.
 assert.equal((await readExecutionEvidence(file,'A',0)).response.value,'saved live');
}));

test('R3: an error reply is recovered as an acknowledged error, never as plain success',()=>{
 const javascript=recover([...execution('A',3),intent('A',0),result('A',0),intent('A',1),result('A',1,{error:'Browser execution exception',result:{exceptionDetails:{text:'Uncaught'}}})]);
 const steps=receipt(javascript,'A').replay.steps;
 assert.deepEqual(steps.map(s=>s.delivery),['acknowledged','acknowledged-error','never-issued']);
 assert.equal(steps[1].error,'Browser execution exception');assert.equal(receipt(javascript,'A').outcome,'stopped');
 // A protocol error reply can have no result body.
 const protocol=recover([...execution('B',2),intent('B',0),result('B',0),intent('B',1),{kind:'replay-result',attempt:'B',index:1,method:'Runtime.evaluate',error:'No node with given id'}]);
 assert.deepEqual(receipt(protocol,'B').replay.steps.map(s=>s.delivery),['acknowledged','acknowledged-error']);
 assert.equal(receipt(protocol,'B').replay.steps[1].error,'No node with given id');
 // Every step was delivered and answered: all_sent, with the error kept.
 assert.equal(receipt(protocol,'B').outcome,'all_sent');assert.equal(receipt(protocol,'B').acknowledged,2);
});

test('R4: a crash between steps reads back as k of n, naming the steps never issued',()=>{
 const partial=recover([...execution('A',3),intent('A',0),result('A',0)]);
 const facts=receipt(partial,'A');
 assert.deepEqual([facts.total,facts.issued,facts.acknowledged],[3,1,1]);
 assert.deepEqual(facts.neverIssuedSteps,[1,2]);assert.deepEqual(facts.uncertainSteps,[]);
 assert.equal(facts.outcome,'stopped');assert.equal(facts.liveReplay,'partial');
 assert.match(facts.warning,/No command was retried/);
 // The plan is durable before the first intent: a crash before it sent nothing.
 const unsent=recover([...execution('B',2)]);
 assert.equal(receipt(unsent,'B').outcome,'nothing_sent');assert.notEqual(unsent.state,'uncertain');
 const beforePlan=recover([...execution('C',2).slice(0,2)]);
 assert.equal(receipt(beforePlan,'C').outcome,'nothing_sent');
 assert.throws(()=>recover([{kind:'replay-result',index:0}]),/attempt ID/);
});

test('results are matched to intents by attempt id and index, not by position',()=>{
 const recovered=recover([...execution('A',1),intent('A',0),result('B',0,{result:{value:'another execution'}})]);
 const steps=receipt(recovered,'A').replay.steps;
 assert.equal(steps[0].delivery,'no-reply');assert.equal(receipt(recovered,'A').outcome,'uncertain');
});

test('a dangling intent whose execution has its own terminal record is not reinterpreted',()=>{
 const refusal={action:'accept',attempt:'A',state:'stopped',liveReplay:'not_started',outcome:'nothing_sent',error:'Replay closed before dispatch',replay:{total:1,sent:0,steps:[{index:0,method:'Runtime.evaluate',state:'refused'}]}};
 const recovered=recover([...execution('A',1),intent('A',0),{kind:'stopped',attempt:'A',lastResolution:refusal}]);
 assert.equal(receipt(recovered,'A').outcome,'nothing_sent');assert.notEqual(recovered.state,'uncertain');
});

test('every acknowledged step is all_sent even when Stop arrives during the final result record',async()=>{
 const controller=new AbortController(),sent=[];
 const error=await replayTrace([entry(0),entry(1)],{initialBindings:new ReplayBindings(),signal:controller.signal,cleanupMs:5,
  record:async event=>{if(event.kind==='replay-result'&&event.index===1){controller.abort(Error('Stop'));return new Promise(()=>{});}},
  connect:async()=>({send:async method=>{sent.push(method);return {};},close:async()=>{}})}).catch(e=>e);
 assert.equal(sent.length,2);assert.deepEqual(error.replay.steps.map(s=>s.state),['sent','sent']);
 assert.equal(error.replay.outcome,'all_sent');assert.equal(error.replay.stoppedDuringBookkeeping,true);
 // The same rule in recovery: a plan whose every step has a result is all_sent.
 const recovered=recover([...execution('A',2),intent('A',0),result('A',0),intent('A',1),result('A',1)]);
 assert.equal(receipt(recovered,'A').outcome,'all_sent');assert.notEqual(recovered.state,'uncertain');
});

test('the attempt reports an execution stopped during final bookkeeping as all_sent',async()=>{
 const controller=new AbortController(),records=[];
 const a=new WorkingAttempt({cleanupTimeoutMs:10,record:async e=>{records.push(e);if(e.kind==='replay-result'&&e.index===1){controller.abort(Error('Stop'));await new Promise(()=>{});}},
  live:{checkpoint:async()=>({identity:'doc'}),review:async()=>({identity:'doc'}),owns:async()=>true,replay:(trace,working,options)=>replayTrace(trace,{...options,cleanupMs:5,initialBindings:new ReplayBindings(),connect:async()=>({send:async()=>({}),close:async()=>{}})})},
  createWorking:async()=>({trace:[entry(0),entry(1)],close:async()=>{}})});
 await a.prepare();await a.review(a.revision);
 await assert.rejects(a.accept(a.revision,a.reviewed.token,controller.signal));
 assert.equal(a.lastResolution.outcome,'all_sent');assert.equal(a.state,'accepted');assert.equal(a.lastResolution.liveReplay,'completed');
 assert.equal(a.receipts.find(r=>r.attempt===a.id).outcome,'all_sent');
});

test('every replay record carries its attempt, and the plan precedes the first intent',async()=>{
 const records=[];
 const a=new WorkingAttempt({record:async e=>{records.push(structuredClone(e));},
  live:{checkpoint:async()=>({identity:'doc'}),review:async()=>({identity:'doc'}),owns:async()=>true,replay:(trace,working,options)=>replayTrace(trace,{...options,initialBindings:new ReplayBindings(),connect:async()=>({send:async()=>({}),close:async()=>{}})})},
  createWorking:async()=>({trace:[entry(0),entry(1)],close:async()=>{}})});
 await a.prepare();await a.review(a.revision);await a.accept(a.revision,a.reviewed.token);
 const replay=records.filter(r=>r.kind.startsWith('replay-'));
 assert(replay.every(r=>r.attempt===a.id),'a replay record lacks its attempt id');
 const plan=records.findIndex(r=>r.kind==='replay-plan');
 assert(plan>=0&&plan<records.findIndex(r=>r.kind==='replay-intent'),'no durable plan before the first intent');
 assert.equal(records[plan].total,2);assert.deepEqual(records[plan].steps.map(s=>s.index),[0,1]);
 const facts=a.receipts.find(r=>r.attempt===a.id);
 assert.deepEqual([facts.total,facts.issued,facts.acknowledged],[2,2,2]);
});

// A lifecycle over fake adapters that records every journal event.
const lifecycle=({checkpoint=async()=>({identity:'doc'}),owns=async()=>true,replay=async()=>({replayed:1,outcome:'all_sent'}),trace=[]}={})=>{
 const records=[];
 const a=new WorkingAttempt({cleanupTimeoutMs:10,record:async e=>{records.push(structuredClone(e));},live:{checkpoint,review:async()=>({identity:'doc'}),owns,replay},
  createWorking:async()=>({trace:structuredClone(trace),execute:async()=>({value:{detail:'prepared in the copy'}}),close:async()=>{}})});
 return {a,records};
};

test('R2: a preparation closed by Stop is recorded as discarded, never as a completed live replay',async()=>{
 const {a,records}=lifecycle();
 // An earlier attempt completed live.
 await a.execute({code:'first()'});await a.review(a.revision);await a.accept(a.revision,a.reviewed.token);
 // A new preparation is then closed by Stop before any acceptance.
 await a.execute({code:'second()'});const second=a.id;await a.close('Stop');
 const discarded=records.find(r=>r.kind==='discarded');
 assert(discarded,'closing a preparation left no recorded fact');
 assert.equal(discarded.attempt,second);assert.equal(discarded.cause,'Stop');
 assert.equal(a.status().state,'discarded');assert.equal(a.status().lastResolution.liveReplay,'not_started');
 assert.deepEqual(a.status().lastResolution.calls,[{code:'second()'}]);
 // The reset label comes from this attempt's own receipt, which does not exist.
 await a.reset();
 assert.equal(a.lastResolution.liveReplay,'not_started');assert.equal(a.lastResolution.state,'empty');
 assert.doesNotMatch(JSON.stringify(records.filter(r=>r.kind==='reset')),/completed live replay remains/);
 // The earlier execution keeps its own receipt.
 assert.deepEqual(a.receipts.map(r=>r.outcome),['all_sent']);
});

test('R2: a preparation still being forked when Stop arrives is recorded as discarded',async()=>{
 let release;const {a,records}=lifecycle();
 await a.execute({code:'first()'});await a.review(a.revision);await a.accept(a.revision,a.reviewed.token);const first=a.id;
 a.live.checkpoint=()=>new Promise(r=>release=r);
 const pending=a.execute({code:'never prepared'}).catch(e=>e);await new Promise(r=>setImmediate(r));
 await a.close('Stop');release({identity:'doc'});
 assert.match((await pending).message,/cancelled/);
 const discarded=records.find(r=>r.kind==='discarded');
 assert(discarded,'a cancelled preparation left no recorded fact');assert.notEqual(discarded.attempt,first);
 assert.equal(a.state,'discarded');assert.deepEqual(a.lastResolution.calls,[]);
 await a.reset();assert.equal(a.lastResolution.liveReplay,'not_started');
});

// Live replay over a fake browser: step 1 is refused (partial) or never answered (uncertain).
const ending=kind=>lifecycle({trace:[entry(0),entry(1)],replay:(trace,working,options)=>replayTrace(trace,{...options,timeoutMs:kind==='uncertain'?50:60000,cleanupMs:5,initialBindings:new ReplayBindings(),
 connect:async()=>({send:async(method,params)=>params.expression==='1'?(kind==='uncertain'?new Promise(()=>{}):{replayRefused:'Target covered'}):{},close:async()=>{}})})});

test('B3: completed executions and mere preparations need no reconciliation',async()=>{
 const {a}=lifecycle();
 await a.execute({code:'draft()'});await a.reset();assert.equal(a.lastResolution.state,'discarded');
 await a.execute({code:'save()'});await a.review(a.revision);await a.accept(a.revision,a.reviewed.token);
 assert(!a.status().unreconciled);await a.execute({code:'next()'});assert.equal(a.state,'prepared');
});

// Facts replay already knows: live answered differently, and reviewed waits.
test('B5: a live reply that differs from the prepared reply is available to the model',async()=>{
 const records=[],trace=[entry(0,{result:{result:{value:'draft saved offline',objectId:'copy-1'}}}),entry(1,{result:{result:{type:'object',objectId:'copy-2'}}})];
 const receipt=await replayTrace(trace,{initialBindings:new ReplayBindings(),record:async e=>{records.push(e);},
  connect:async()=>({send:async(method,params)=>params.expression==='0'?{result:{value:'saved revision 42',objectId:'live-7'}}:{result:{type:'object',objectId:'live-8'}},close:async()=>{}})});
 assert.equal(receipt.outcome,'all_sent');assert.equal(receipt.steps[0].result.result.value,'saved revision 42');
 // Identity fields always differ between the copy and live; they are not a difference.
 assert.equal(records.filter(r=>r.kind==='replay-result').length,2);
 // The retained receipt keeps the flag; the payloads stay in the result records.
 const {a}=lifecycle({trace,replay:(t,working,options)=>replayTrace(t,{...options,initialBindings:new ReplayBindings(),connect:async()=>({send:async(method,params)=>params.expression==='0'?{result:{value:'saved revision 42'}}:{result:{type:'object'}},close:async()=>{}})})});
 await a.prepare();await a.review(a.revision);await a.accept(a.revision,a.reviewed.token);
 assert.equal(a.receipts.at(-1).issued,2);assert.equal(a.receipts.at(-1).result.steps[0].result,undefined);
});

const waited=(ms,started)=>({connection:'wait',method:'BrowserUse.wait',params:{milliseconds:ms},started,finished:started+ms,replied:true,result:{}});
test('B5: a reviewed 3 s wait replays as at least 3 s, never reaches the browser, and Stop cancels it',async()=>{
 const trace=[entry(0),waited(3000,3),{...entry(1),started:3004,finished:3005}];
 const sent=[],connect=async()=>({send:async(method,params)=>{sent.push({method,at:performance.now()});return {};},close:async()=>{}});
 const records=[],receipt=await replayTrace(trace,{initialBindings:new ReplayBindings(),record:async e=>{records.push(e);},connect});
 assert.deepEqual(sent.map(s=>s.method),['Runtime.evaluate','Runtime.evaluate'],'the wait was sent to the browser');
 assert(sent[1].at-sent[0].at>=3000,`live waited only ${Math.round(sent[1].at-sent[0].at)} ms`);
 assert.equal(receipt.outcome,'all_sent');assert.equal(receipt.steps[1].delivery,'acknowledged');
 assert(records.some(r=>r.kind==='replay-result'&&r.method==='BrowserUse.wait'&&r.result.waitedMilliseconds===3000));
 // Stop during the wait ends it at once; the wait and what follows were never issued.
 sent.length=0;const controller=new AbortController();setTimeout(()=>controller.abort(Error('Stop')),200);
 const started=performance.now(),stopped=await replayTrace(trace,{initialBindings:new ReplayBindings(),signal:controller.signal,record:async()=>{},connect}).catch(e=>e);
 assert(performance.now()-started<1000,'Stop waited for the reviewed wait');
 assert.equal(stopped.message,'Stop');assert.equal(sent.length,1);
 assert.deepEqual(stopped.replay.steps.map(s=>s.delivery),['acknowledged','never-issued','never-issued']);assert.equal(stopped.replay.outcome,'stopped');
});

test('B5: waits that alone reach the segment deadline are refused before anything is sent',async()=>{
 let connects=0;
 const error=await replayTrace([entry(0),waited(3000,3),waited(3000,3004)],{initialBindings:new ReplayBindings(),timeoutMs:5000,record:async()=>{},connect:async()=>{connects++;return {send:async()=>({}),close:async()=>{}};}}).catch(e=>e);
 assert.match(error.message,/waits total 6000 ms/);assert.equal(error.replay.outcome,'nothing_sent');assert.equal(connects,0);
});

// The copy's lost information, as facts on the trace clock.
const offline=()=>{let now=0;const control=new EventEmitter(),sent=[];control.send=async(method,params,session)=>{sent.push({method,session});return {};};const network=new OfflineNetwork(control,{now:()=>now});return {network,sent,emit:(at,event)=>{now=at;control.emit('event',event);}};};
test('B6: the copy records every outbound attempt it could not complete, timed on the trace clock',async()=>{
 const {network,sent,emit}=offline();await network.start();
 emit(1,{method:'Target.attachedToTarget',params:{sessionId:'page'}});await Promise.all([...network.pending]);
 assert.deepEqual(sent.filter(s=>s.session==='page').map(s=>s.method),['Fetch.enable','Network.enable','Target.setAutoAttach']);
 // A failure Fetch could not intercept can come first; the earliest loss counts.
 emit(90,{method:'Network.requestWillBeSent',sessionId:'page',params:{requestId:'early',request:{url:'https://example.invalid/poll'}}});
 emit(95,{method:'Network.loadingFailed',sessionId:'page',params:{requestId:'early',errorText:'net::ERR_INTERNET_DISCONNECTED'}});
 emit(100,{method:'Fetch.requestPaused',sessionId:'page',params:{requestId:'f1',networkId:'n1',request:{url:'https://example.invalid/save',method:'POST',postData:'a=1'}}});
 emit(101,{method:'Network.loadingFailed',sessionId:'page',params:{requestId:'n1',errorText:'net::ERR_ABORTED'}});
 emit(102,{method:'Network.loadingFailed',sessionId:'page',params:{requestId:'page-cancelled',errorText:'net::ERR_ABORTED',canceled:true}});
 emit(120,{method:'Network.webSocketCreated',sessionId:'page',params:{requestId:'ws',url:'wss://example.invalid/live'}});
 for(let i=0;i<200;i++)emit(130+i,{method:'Network.webSocketFrameSent',sessionId:'page',params:{requestId:'ws',response:{payloadData:'{"op":"save"}'}}});
 await Promise.all([...network.pending]);
 const status=network.status();
 assert.deepEqual(status.requests.map(r=>[r.url,r.at]),[['https://example.invalid/save',100]]);
 assert.equal(status.firstLossAt,95);
 assert.deepEqual([status.uncompletable.total,status.uncompletable.failed,status.uncompletable.websockets,status.uncompletable.frames],[202,1,1,200]);
 assert.equal(status.uncompletable.items.length,128,'the list is bounded; the totals are not');
 assert.deepEqual(status.uncompletable.items.slice(0,3).map(i=>[i.kind,i.url,i.at]),[['failed','https://example.invalid/poll',95],['websocket','wss://example.invalid/live',120],['frame','wss://example.invalid/live',130]]);
});

test('B6: steps prepared after the copy first lost information are marked afterLoss in the plan, the receipt and recovery',async()=>{
 const {markLoss}=await import('./vm/pair.mjs');
 const {network,emit}=offline();await network.start();emit(1,{method:'Target.attachedToTarget',params:{sessionId:'page'}});
 // Call 0 issues two commands; a request is cancelled at 25; call 1 issues one more.
 const script=[[entry(0,{started:10,finished:12}),entry(1,{started:20,finished:22})],[entry(2,{started:30,finished:32})]];let calls=0;
 const working={trace:[],close:async()=>{},
  async refreshTrace(){this.network=network.status();this.blocked=this.network.requests;this.loss=markLoss(this.trace,this.network);},
  async execute(){this.trace.push(...structuredClone(script[calls++]));await this.refreshTrace();return {value:{detail:'prepared'}};}};
 const records=[];
 const a=new WorkingAttempt({record:async e=>{records.push(structuredClone(e));},createWorking:async()=>working,
  live:{checkpoint:async()=>({identity:'doc'}),review:async()=>({identity:'doc'}),owns:async()=>true,replay:(trace,w,options)=>replayTrace(trace,{...options,initialBindings:new ReplayBindings(),connect:async()=>({send:async()=>({}),close:async()=>{}})})}});
 await a.execute({code:'fill the form'});
 emit(25,{method:'Fetch.requestPaused',sessionId:'page',params:{requestId:'f1',request:{url:'https://example.invalid/autosave',method:'POST'}}});
 await a.execute({code:'submit'});
 assert.deepEqual(a.status().preparedCalls.map(c=>!!c.afterLoss),[false,true]);
 await a.review(a.revision);await a.accept(a.revision,a.reviewed.token);
 const plan=records.find(r=>r.kind==='replay-plan');
 assert.deepEqual(plan.steps.map(s=>[s.index,s.call,!!s.afterLoss]),[[0,0,false],[1,0,false],[2,1,true]]);
 const receipt=a.receipts.at(-1);
 assert.deepEqual(receipt.result.steps.map(s=>!!s.afterLoss),[false,false,true]);
 assert.deepEqual(receipt.loss,{firstLossAt:25,blocked:1,uncompletable:0});
 assert.equal(records.find(r=>r.kind==='accept-intent').network.requests[0].at,25);
 // A crash before the terminal record: the rebuilt receipt keeps the same facts.
 const recovered=recoverExecution(records.filter(r=>r.kind!=='accepted'),new WorkingAttempt({}));
 const rebuilt=recovered.receipts.at(-1);
 assert.equal(rebuilt.recovered,true);assert.deepEqual(rebuilt.replay.steps.map(s=>!!s.afterLoss),[false,false,true]);
 assert.deepEqual(rebuilt.loss,{firstLossAt:25,blocked:1,uncompletable:0});
});

test('B2: a preparation abandoned by a crash is reported for discard on the next open',async()=>{
 const {foldExecution}=await import('./journal.mjs');
 const prepared=foldExecution([{kind:'prepared',attempt:'A'},{kind:'working-call',attempt:'A'}]);
 assert.equal(prepared.abandoned,'A');
 assert.equal(foldExecution([{kind:'prepared',attempt:'A'},{kind:'discarded',attempt:'A'}]).abandoned,null);
 assert.equal(foldExecution([...execution('B',1),intent('B',0),result('B',0)]).abandoned,null);
});
