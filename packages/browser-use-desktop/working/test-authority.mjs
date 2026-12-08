// One execution authority: what it may wait for, how quickly it stops, and
// what it reports when it refuses before anything reaches the live browser.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {replayTrace,ReplayBindings} from './trace.mjs';
import {WorkingAttempt} from './attempt.mjs';
const entry=(i=0,extra={})=>({connection:1,method:'Runtime.evaluate',params:{expression:String(i)},started:i*10+1,finished:i*10+2,replied:true,result:{},...extra});
const never=()=>new Promise(()=>{});
const options=extra=>({initialBindings:new ReplayBindings(),record:async()=>{},cleanupMs:5,...extra});

// A dialog opener that never answered in the copy (its call timed out locally)
// followed by the answer. Live, the opener replies only once it is answered.
const dialogPair=replied=>[entry(0,{finished:5,replied,...(replied?{}:{error:'CDP timeout: Runtime.evaluate',result:undefined})}),entry(1,{method:'Page.handleJavaScriptDialog',params:{accept:true}})];
const dialogBrowser=()=>{let answer;const answered=new Promise(r=>answer=r),sent=[];return {sent,connect:async()=>({send:async method=>{sent.push(method);if(method==='Page.handleJavaScriptDialog'){answer();return {};}await answered;return {result:{value:true}};},close:async()=>{}})};};

test('a call that got no browser reply in the copy is not a dependency live',async()=>{
 const browser=dialogBrowser();
 const receipt=await replayTrace(dialogPair(false),options({timeoutMs:2000,connect:browser.connect}));
 assert.equal(receipt.outcome,'all_sent');assert.deepEqual(browser.sent,['Runtime.evaluate','Page.handleJavaScriptDialog']);
});
test('a call whose reply arrived before the next call began is still waited on',async()=>{
 const browser=dialogBrowser();
 const error=await replayTrace(dialogPair(true),options({timeoutMs:150,connect:browser.connect})).catch(e=>e);
 assert.match(error.message,/deadline/);assert.equal(error.replay.outcome,'uncertain');assert.deepEqual(browser.sent,['Runtime.evaluate']);
});

test('withdrawn authorization stops the replay while a reply is outstanding',async()=>{
 const withdrawnAt=performance.now()+40,sent=[];
 const validate=()=>{if(performance.now()>withdrawnAt)throw Error('Review superseded by steering or cancellation');};
 const started=performance.now();
 const error=await replayTrace([entry(0),entry(1)],options({timeoutMs:5000,validate,connect:async()=>({send:async()=>{sent.push(1);return never();},close:async()=>{}})})).catch(e=>e);
 assert(performance.now()-started<1000,'stopping waited for the outstanding reply');
 assert.match(error.message,/superseded/);assert.equal(sent.length,1);
 assert.deepEqual(error.replay.steps.map(s=>s.state),['unknown','unsent']);assert.equal(error.replay.outcome,'uncertain');
});

test('refusals known before sending carry an explicit nothing-sent receipt',async()=>{
 let connects=0;const connect=async()=>{connects++;return {send:async()=>({}),close:async()=>{}};};
 const unsettled=await replayTrace([entry(0),{...entry(1),finished:undefined}],options({connect})).catch(e=>e);
 assert.match(unsettled.message,/unsettled/);assert.equal(unsettled.replay.outcome,'nothing_sent');assert.equal(unsettled.replay.sent,0);
 const controller=new AbortController();controller.abort(Error('Stopped before acceptance'));
 const aborted=await replayTrace([entry(0)],options({signal:controller.signal,connect})).catch(e=>e);
 assert.equal(aborted.replay.outcome,'nothing_sent');assert.equal(connects,0);
});

const lifecycle=({trace=[entry(0),entry(1)],owns=async()=>true,send}={})=>{
 const records=[],sent=[];let issued;const dispatched=new Promise(r=>issued=r);
 const a=new WorkingAttempt({cleanupTimeoutMs:10,record:async e=>{records.push(e);},live:{checkpoint:async()=>({identity:'doc'}),review:async()=>({identity:'doc'}),owns,replay:(t,working,o)=>replayTrace(t,{...o,cleanupMs:5,initialBindings:new ReplayBindings(),connect:async()=>({send:async(...args)=>{sent.push(args[0]);issued();return send?send(...args):never();},close:async()=>{}})})},createWorking:async()=>({trace:structuredClone(trace),close:async()=>{}})});
 return {a,records,sent,dispatched};
};

test('accepting a copy with a command still awaiting its reply is a refusal, not an execution',async()=>{
 const {a,records,sent}=lifecycle({trace:[entry(0),{...entry(1),finished:undefined}]});
 await a.prepare();await assert.rejects(a.review(a.revision),/pending/);
 assert.equal(a.reviewed,null);
 assert.equal(sent.length,0);assert(!records.some(r=>r.kind==='accept-intent'),'an execution intent was recorded for a refused acceptance');
});

test('preparation waits for the lifecycle lock while a replay is still unwinding',async()=>{
 const {a,dispatched}=lifecycle();
 await a.prepare();const first=a.id;await a.review(a.revision);
 const accepted=a.accept(a.revision,a.reviewed.token).catch(e=>e);await dispatched;
 const closing=a.close();
 await assert.rejects(a.prepare(),/busy/);
 await closing;const error=await accepted;
 assert.equal(error.replay.outcome,'uncertain');assert.equal(a.lastResolution.attempt,first);assert.equal(a.id,first);
});

test('the live observation path sends only the fixed observation, whatever the caller passed',async()=>{
 const {vmHost}=await import('./vm/host.mjs');const sent=[];
 const machine={request:async(url,body)=>{sent.push({url,body});return {value:{tree:'live'}};}};
 const attempt={state:'empty',status:()=>({state:'empty',preparedCalls:[]}),close:async()=>{}};
 const host=await vmHost(machine,{directory:'/unused',createPair:async()=>({attempt,close:async()=>{}})});
 const run={closed:false,epoch:0,workspace:'/unused'};await host.begin(run);
 await host.agent(run,{fn:'observe',code:'bu.click(1)  # arbitrary',args:{tree_limit:5},timeout:30});
 assert.deepEqual(sent,[{url:'/execute',body:{fn:'observe',args:{tree_limit:5},timeout:30}}]);
});
