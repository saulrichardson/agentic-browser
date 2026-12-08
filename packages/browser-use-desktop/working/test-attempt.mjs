import test from 'node:test';
import assert from 'node:assert/strict';
import {WorkingAttempt} from './attempt.mjs';
import {EventEmitter} from 'node:events';
import {ReplayBindings,replayTrace,dialogTransport,executionTrace} from './trace.mjs';
import {parseResponse,responseSchema} from '../agent/operations.mjs';
import {OfflineNetwork} from './vm/offline-network.mjs';
import {Executor} from '../agent/executor.mjs';
import {callExtension} from './extension.mjs';

test('invalid browser API arguments fail before any browser connection or effect',async()=>{
 for(const args of [{},{url:'https://example.org'},'',null,0])
  await assert.rejects(callExtension({}, {namespace:'tabs',method:'create',args}),/array of positional arguments/);
});

test('browser facilities wake an idle extension and dispatch the requested API once',async()=>{
 const calls=[];let awake=false;
 const page={type:'page',targetId:'page'},worker={type:'service_worker',targetId:'worker',url:'chrome-extension://extension/worker.js'};
 const session={extension:{id:'extension'},control:{send:async()=>({targetInfos:awake?[page,worker]:[page]})},raw:async(_id,method,params,sid)=>{
  calls.push({method,params,sid});
  if(method==='Target.attachToTarget')return {sessionId:params.targetId+'-session'};
  if(method==='ServiceWorker.startWorker'){awake=true;return {};}
  if(method==='Runtime.evaluate')return {result:{value:params.expression.startsWith('typeof')?true:['result']}};
  return {};
 }};
 assert.deepEqual(await callExtension(session,{namespace:'bookmarks',method:'search',args:['needle']}),['result']);
 assert.equal(calls.filter(c=>c.method==='ServiceWorker.startWorker').length,1);
 assert.equal(calls.filter(c=>c.method==='Runtime.evaluate'&&c.params.expression.startsWith('(async job')).length,1);
 assert.deepEqual(calls.filter(c=>c.method==='Target.detachFromTarget').map(c=>c.params.sessionId),['page-session','worker-session']);
});

test('failed extension startup releases its inspector without dispatching the requested API',async()=>{
 const calls=[];
 const session={extension:{id:'extension'},control:{send:async()=>({targetInfos:[{type:'page',targetId:'page'}]})},raw:async(_id,method,params)=>{
  calls.push(method);if(method==='Target.attachToTarget')return {sessionId:'page-session'};
  if(method==='ServiceWorker.startWorker')throw Error('Registration missing');return {};
 }};
 await assert.rejects(callExtension(session,{namespace:'bookmarks',method:'create',args:[{title:'never created'}]}),/Registration missing/);
 assert.equal(calls.at(-1),'Target.detachFromTarget');assert(!calls.includes('Runtime.evaluate'));
});

test('coordinates use displayed live geometry without looking up clone targets',async()=>{
 const sent=[],executor=new Executor({agent:async(_run,request)=>{sent.push(request);return {value:{dispatched:true}};}},null,{},{});
 const view={meta:{capture:{imageToViewport:{scaleX:1,scaleY:1}}}};
 await executor.interact({},view,{type:'click_xy',x:110,y:180});
 assert.deepEqual(sent[0].args.capture,view.meta.capture);
 assert.deepEqual(sent[0].args.interaction,{type:'click_xy',x:110,y:180});
 assert.throws(()=>parseResponse(JSON.stringify({decision:'propose',intent:'Perform the requested browser step',actions:[{type:'click',ref:'1'}]}),{phase:'review'}),/rehearsal is pending/);
});

function fixture({replay}={}) {
 let identity='tab/document',content='first',calls=0,closed=0;
 const live={checkpoint:async()=>({identity:'base'}),review:async()=>({identity,current:content,prepared:'draft'}),owns:async reviewed=>identity===reviewed,replay:async()=>{calls++;return replay?replay():{replayed:1};}};
 const a=new WorkingAttempt({live,createWorking:async()=>({trace:[],execute:async()=>42,close:async()=>{closed++;}})});
 return {a,changeContent:()=>content='animated',changeIdentity:()=>identity='another document',get calls(){return calls;},get closed(){return closed;}};
}
test('a code exception and partial output both remain visible in pending work',async()=>{
 const a=new WorkingAttempt({live:{checkpoint:async()=>({identity:'tab'})},createWorking:async()=>({trace:[],execute:async()=>({output:'Partial working result',error:'TypeError: bad assumption'}),close:async()=>{}})});
 await a.execute({code:'print("Partial working result"); raise TypeError("bad assumption")'});
 assert.match(a.status().preparedCalls[0].outcome,/TypeError: bad assumption/);
 assert.match(a.status().preparedCalls[0].outcome,/Partial working result/);
 assert.equal(a.state,'prepared');await a.close();
});
test('a shortened prepared-call result tells the model it is incomplete',async()=>{
 const {a}=fixture();await a.prepare();a.working.execute=async()=>({output:'row\n'.repeat(1500)});
 await a.execute({code:'print(long_table)'});assert.match(a.status().preparedCalls[0].outcome,/Tool result truncated: showing 4000 of 6000 characters/);
 await a.close();
});
test('discard preserves the last bounded working feedback without treating it as live success',async()=>{
 const {a}=fixture();await a.prepare();a.working.execute=async()=>({error:'Unknown reference: choose from the displayed view',output:'partial draft'});
 await a.execute({code:'invalid target'});await a.reset();
 assert.match(a.status().lastResolution.lastWorkingOutcome,/Unknown reference/);
 assert.match(a.status().lastResolution.lastWorkingOutcome,/partial draft/);
 assert.equal(a.status().lastResolution.state,'discarded');assert.equal(a.status().lastResolution.liveReplay,'not_started');assert.deepEqual(a.status().preparedCalls,[]);
 await a.execute({code:'corrected target'});await a.review(a.revision);await a.accept(a.revision,a.status().review.token);
 assert.doesNotMatch(a.status().lastResolution.lastWorkingOutcome,/Unknown reference|partial draft/);await a.close();
});
test('acceptance retains bounded prepared feedback separately from the actual replay result',async()=>{
 const {a}=fixture({replay:()=>({replayed:3,outcome:'actual live replay receipt'})});
 await a.prepare();a.working.execute=async()=>({output:'prepared-only observation '.repeat(250)});
 await a.execute({code:'inspect something'});await a.review(a.revision);await a.accept(a.revision,a.status().review.token);
 const receipt=a.status().lastResolution;
 assert.match(receipt.lastWorkingOutcome,/prepared-only observation/);
 assert.match(receipt.lastWorkingOutcome,/Tool result truncated/);
 assert.equal(receipt.result.outcome,'actual live replay receipt');assert.equal(receipt.liveReplay,'completed');
 assert.equal(receipt.calls[0].outcome,undefined);assert.deepEqual(a.status().preparedCalls,[]);
 await a.close();
});
test('review captures protocol replies that settled after the working call returned',async()=>{
 // The call returns while its command still awaits a reply; review sees it settle.
 const {a}=fixture();await a.prepare();a.working.execute=async()=>{a.working.trace=[{started:1,method:'Runtime.evaluate'}];return 42;};
 await a.execute({code:'draft'});
 a.working.refreshTrace=async()=>{a.working.trace=[{started:1,finished:2,method:'Runtime.evaluate',result:{}}];};
 // The entry belongs to the prepared call (index 0) during which it was first seen.
 a.live.replay=async trace=>{assert.equal(trace[0].finished,2);assert.equal(trace[0].call,0);return {replayed:1};};
 await a.review(a.revision);await a.accept(a.revision,a.status().review.token);
});
test('fresh review permits changing page content, never unreviewed acceptance',async()=>{
 const f=fixture(),a=f.a;await a.execute({code:'draft'});
 await assert.rejects(a.accept(a.revision),/review token/);
 f.changeContent();assert.equal((await a.review(a.revision)).current,'animated');
 const token=a.status().review.token;f.changeContent();await a.accept(a.revision,token);assert.equal(f.calls,1);
 await assert.rejects(a.accept(a.revision,token),/current prepared revision/);
});
test('new calls, a newer review, and discard invalidate acceptance while a changed live document permits replay',async()=>{
 const f=fixture(),a=f.a;await a.execute({code:'draft'});await a.review(a.revision);const old=a.status().review.token;
 await a.review(a.revision);await assert.rejects(a.accept(a.revision,old),/review token/);
 const token=a.status().review.token;await a.execute({code:'edit'});await assert.rejects(a.accept(a.revision,token),/review token/);
 await a.review(a.revision);f.changeIdentity();await a.accept(a.revision,a.status().review.token);assert.equal(f.calls,1);
 await a.reset();await assert.rejects(a.accept(a.revision,token),/current prepared revision/);
});
test('the latest decision names its actual prepared calls and replaces the previous receipt',async()=>{
 const {a}=fixture();await a.execute({code:'inspect only'});await a.review(a.revision);await a.accept(a.revision,a.status().review.token);
 assert.deepEqual(a.status().lastResolution.calls,[{code:'inspect only'}]);assert.deepEqual(a.status().preparedCalls,[]);
 await a.execute({code:'new draft'});assert.deepEqual(a.status().lastResolution.calls,[{code:'inspect only'}]);
 await a.reset();assert.deepEqual(a.status().lastResolution.calls,[{code:'new draft'}]);
 assert.equal(a.status().lastResolution.state,'discarded');
});
test('partial replay and lost replies remain uncertain and cannot automatically retry',async()=>{
 const f=fixture({replay:()=>{throw Error('reply lost');}}),a=f.a;await a.execute({code:'draft'});await a.review(a.revision);
 await assert.rejects(a.accept(a.revision,a.status().review.token),/reply lost/);assert.equal(f.calls,1);assert.equal(a.state,'uncertain');assert.equal(f.closed,1);
 await a.execute({code:'prepare recovery'});assert.equal(f.calls,1);
 assert.equal(a.receipts.at(-1).outcome,'uncertain');await a.reset();

});
test('cancelled acceptance never sends a browser call',async()=>{
 const f=fixture(),a=f.a;await a.execute({code:'draft'});await a.review(a.revision);const c=new AbortController();c.abort();
 await assert.rejects(a.accept(a.revision,a.status().review.token,c.signal));assert.equal(f.calls,0);
});
test('working schema exposes one proposal route with no direct escape',()=>{
 const envelope={decision:'propose',intent:'Perform the requested browser step',actions:[{type:'code',code:'bu.state()'}]};
 assert.equal(parseResponse(JSON.stringify(envelope)).actions[0].type,'code');
 assert.throws(()=>parseResponse(JSON.stringify({...envelope,mode:'direct'})));
 assert.equal(responseSchema().anyOf[0].properties.mode,undefined);
});
test('replay refuses unknown IDs and preserves overlapping dialog calls',async()=>{
  const bindings=new ReplayBindings();assert.throws(()=>bindings.translate({targetId:'unknown'}),/Unmapped/);
  let release;const events=[];const wait=new Promise(r=>release=r);
  const trace=[{connection:1,method:'Runtime.evaluate',params:{expression:'confirm("hello")'},started:1,finished:4,result:{}},{connection:1,method:'Page.handleJavaScriptDialog',params:{accept:true},started:2,finished:3,result:{}}];
  await replayTrace(trace,{initialBindings:bindings,record:async()=>{},connect:async()=>({send:async method=>{events.push(method);if(method==='Runtime.evaluate')await wait;else release();return {};},close(){}})});
  assert.deepEqual(events,['Runtime.evaluate','Page.handleJavaScriptDialog']);
});
test('extension handles map by returned browser identity, never by coincidental numeric ID',()=>{
  const b=new ReplayBindings();b.bind('extension:tabs',10,70);b.learnExtension('tabs',[{id:10,windowId:1,url:'https://a/',title:'A'}],[{id:70,windowId:5,url:'https://a/',title:'A'}]);
  assert.deepEqual(b.extensionParams({namespace:'tabs',method:'update',args:[10,{active:true}]}).args,[70,{active:true}]);
  assert.deepEqual(b.extensionParams({namespace:'tabs',method:'query',args:[{windowId:1}]}).args,[{windowId:5}]);
  assert.throws(()=>b.extensionParams({namespace:'tabs',method:'remove',args:[99]}),/Unmapped/);
});
test('same-browser snapshot preserves observed API identities across attempts, including duplicate labels',()=>{
 const b=new ReplayBindings();
 b.rememberExtension('bookmarks',[{id:'0',children:[{id:'1',title:'Folder',children:[{id:'7',title:'Same',url:'https://a/'},{id:'8',title:'Same',url:'https://a/'}]}]}]);
 b.rememberExtension('windows',[{id:30,tabs:[{id:40,windowId:30,groupId:-1}]}]);
 const fork=new ReplayBindings(new Map([...b.maps].map(([k,v])=>[k,new Map(v)])));
 assert.deepEqual(fork.extensionParams({namespace:'bookmarks',method:'create',args:[{parentId:'1',title:'New'}]}).args,[{parentId:'1',title:'New'}]);
 assert.deepEqual(fork.extensionParams({namespace:'bookmarks',method:'update',args:['8',{title:'Renamed'}]}).args,['8',{title:'Renamed'}]);
 assert.deepEqual(fork.extensionParams({namespace:'tabs',method:'update',args:[40,{active:true}]}).args,[40,{active:true}]);
 assert.throws(()=>fork.extensionParams({namespace:'bookmarks',method:'remove',args:['999']}),/Unmapped/);
 assert.throws(()=>new ReplayBindings().extensionParams({namespace:'bookmarks',method:'remove',args:['8']}),/Unmapped/);
});

test('dialog replay waits for the actual opening event and closes pending waits',async()=>{
  const events=new EventEmitter(),sent=[];
  const transport=dialogTransport(events,async method=>{sent.push(method);return {};});
  const handling=transport.send('Page.handleJavaScriptDialog',{accept:true},'page');
  await new Promise(r=>setImmediate(r));assert.deepEqual(sent,[]);
  events.emit('event',{method:'Page.javascriptDialogOpening',sessionId:'page'});await handling;assert.equal(sent.length,1);
  const pending=transport.send('Page.handleJavaScriptDialog',{accept:true},'other');transport.close();await assert.rejects(pending,/closed before/);
});

test('live execution failure stops even when preparation failed; live success is permitted',async()=>{
  const trace=[{connection:1,method:'DOM.getNodeForLocation',params:{x:1,y:2},started:1,finished:2,error:'No node found at given location'}];
  const common={initialBindings:new ReplayBindings(),record:async()=>{}};
  await assert.rejects(replayTrace(trace,{...common,connect:async()=>({send:async()=>({replayProtocolError:trace[0].error}),close(){}})}),/No node found/);
  assert.equal((await replayTrace(trace,{...common,connect:async()=>({send:async()=>({}),close(){}})})).outcome,'all_sent');
});
test('replay does not turn deliberation into browser delays',async()=>{
  const trace=[{connection:1,method:'one',params:{},result:{},call:1,started:1,finished:2},{connection:1,method:'two',params:{},result:{},call:2,started:100000,finished:100001}];
  assert.equal((await replayTrace(trace,{initialBindings:new ReplayBindings(),signal:AbortSignal.timeout(3000),record:async()=>{},connect:async()=>({send:async()=>({}),close(){}})})).replayed,2);
});

test('nested frame-tree IDs authorize the corresponding replay frame only',()=>{
 const b=new ReplayBindings();b.bind('frame','child','real-child');b.learn({frameTree:{frame:{id:'top'},childFrames:[{frame:{id:'child'}}]}},{frameTree:{frame:{id:'real-top'},childFrames:[{frame:{id:'real-child'}}]}});
 assert.deepEqual(b.translate({frameId:'child'}),{frameId:'real-child'});
});

test('replay ignores changed result structure that supplies no later identity',async()=>{
 const trace=[{connection:1,method:'inspect',params:{},result:{nodes:[{backendDOMNodeId:5,name:{value:'old'}}]},started:1,finished:2},{connection:1,method:'action',params:{},result:{},started:3,finished:4}];
 const result=await replayTrace(trace,{initialBindings:new ReplayBindings(),record:async()=>{},connect:async()=>({send:async()=>({nodes:[{backendDOMNodeId:8},{backendDOMNodeId:9}]}),close(){}})});
 assert.equal(result.replayed,2);
});
test('post-action results do not rebind already consumed identities',async()=>{
 const node=(id,name)=>({backendDOMNodeId:id,role:{value:'button'},name:{value:name}});
 const trace=[
  {connection:1,method:'inspect',params:{},result:{nodes:[node(5,'Open')]},started:1,finished:2},
  {connection:1,method:'use',params:{backendNodeId:5},result:{},started:3,finished:4},
  {connection:1,method:'inspect',params:{},result:{nodes:[node(5,'Open')]},started:5,finished:6},
 ];
 const run=async entries=>{const bindings=new ReplayBindings();bindings.bind('backend',5,5);let inspections=0;return replayTrace(entries,{initialBindings:bindings,record:async()=>{},connect:async()=>({send:async method=>method==='inspect'?{nodes:[node(++inspections===1?5:8,inspections===1?'Open':'Next page')]}:{},close(){}})});};
 assert.equal((await run(trace)).replayed,3);
 // The same change remains a refusal when a later command would use the node.
 await assert.rejects(run([...trace,{connection:1,method:'use',params:{backendNodeId:5},result:{},started:7,finished:8}]),/missing or ambiguous/);
});
test('observation pruning retains identity dependencies and every model browser call',()=>{
 const trace=[
  {observation:true,method:'Page.enable',params:{},result:{}},
  {observation:true,method:'Target.attachToTarget',params:{targetId:'tab'},result:{sessionId:'session'}},
  {observation:true,method:'Page.captureScreenshot',params:{},result:{data:'old pixels'}},
  {observation:true,method:'Runtime.evaluate',params:{expression:'installObserverHelpers()'},result:{}},
  {method:'Runtime.evaluate',params:{expression:'inspectAndMaybeChange()'},sessionId:'session',result:{}},
 ];
 assert.deepEqual(executionTrace(trace).map(x=>x.method),['Page.enable','Target.attachToTarget','Runtime.evaluate']);
});
test('navigation does not depend on identities used only by automatic view rendering',async()=>{
 const trace=[
  {observation:true,connection:1,method:'Accessibility.getFullAXTree',params:{},result:{nodes:[{backendDOMNodeId:5}]},started:1,finished:2},
  {observation:true,connection:1,method:'DOM.resolveNode',params:{backendNodeId:5},result:{object:{objectId:'view-only'}},started:3,finished:4},
  {observation:true,connection:1,method:'Runtime.callFunctionOn',params:{objectId:'view-only',functionDeclaration:'function(){return this.value}'},result:{},started:5,finished:6},
  {connection:1,method:'Page.navigate',params:{url:'https://example.org/'},result:{},started:7,finished:8},
 ];
 const sent=[];const result=await replayTrace(executionTrace(trace),{initialBindings:new ReplayBindings(),record:async()=>{},connect:async()=>({send:async method=>{sent.push(method);return {};},close(){}})});
 assert.equal(result.replayed,1);assert.deepEqual(sent,['Page.navigate']);
 // Explicit inspection is a real model operation, including any invoked code.
 assert.equal(executionTrace(trace.map(e=>({...e,observation:false}))).length,4);
});
test('copied node identities need no incidental renderer object-handle rediscovery',async()=>{
 const initial=new ReplayBindings();initial.bind('backend',42,42);
 const trace=[
  {observation:true,connection:1,method:'Runtime.getProperties',params:{objectId:'temporary-array'},result:{result:[{name:'0',value:{objectId:'temporary-node'}}]},started:1,finished:2},
  {observation:true,connection:1,method:'DOM.describeNode',params:{objectId:'temporary-node'},result:{node:{backendNodeId:42}},started:3,finished:4},
  {connection:1,method:'DOM.setFileInputFiles',params:{backendNodeId:42,files:['/owned/file.csv']},result:{},started:5,finished:6},
 ];
 const sent=[];await replayTrace(executionTrace(trace,initial),{initialBindings:initial,record:async()=>{},connect:async()=>({send:async(method,params)=>{sent.push({method,params});return {};},close(){}})});
 assert.deepEqual(sent,[{method:'DOM.setFileInputFiles',params:{backendNodeId:42,files:['/owned/file.csv']}}]);
 assert.equal(executionTrace(trace,new ReplayBindings()).length,3,'New identities still require their provider chain');
 assert.equal(executionTrace(trace.map(x=>({...x,observation:false})),initial).length,3,'Explicit model calls remain recorded operations');
});

test('closing while review capture is pending cannot issue an approval token',async()=>{
 const f=fixture(),a=f.a;await a.execute({code:'draft'});let resume;
 a.live.review=()=>new Promise(r=>resume=r);const pending=a.review(a.revision);await a.close();resume({identity:'tab'});
 await assert.rejects(pending,/invalidated/);assert.equal(a.status().review,null);
});
test('unrelated extension results do not invalidate a recorded call',async()=>{
 const trace=[{method:'BrowserUse.extension',connection:1,params:{namespace:'tabs',method:'query',args:[{}]},result:[{id:1,url:'old',title:'old'}],started:1,finished:2}];
 const result=await replayTrace(trace,{initialBindings:new ReplayBindings(),record:async()=>{},connect:async()=>({send:async()=>[{id:2,url:'new',title:'new'},{id:3}],close(){}})});
 assert.equal(result.replayed,1);
});

test('VM host shows actual live state after uncertain replay, never the cached review',async()=>{
 const {vmHost}=await import('./vm/host.mjs');
 const f=fixture({replay:()=>{throw Error('partial replay');}}),a=f.a;
 a.live.review=async()=>({identity:'tab/document',current:{value:{tree:'live before'}},prepared:{value:{tree:'working draft'}}});
 const host=await vmHost({request:async()=>({value:{tree:'actual partial result'}})},{directory:'/unused',createPair:async()=>({attempt:a,close:async()=>{}})});
 const run={epoch:1,controller:new AbortController()};await host.begin(run);await a.execute({code:'draft'});
 await host.workingReview(run,a.revision);assert.equal((await host.agent(run,{fn:'observe'})).value.tree,'live before');
 await assert.rejects(host.workingAccept(run,a.revision,a.status().review.token,run.epoch),/partial replay/);
 assert.equal((await host.agent(run,{fn:'observe'})).value.tree,'actual partial result');
 await host.close();
});

test('model observation automatically pairs pending work with live evidence without accepting',async()=>{
 const {vmHost}=await import('./vm/host.mjs');const f=fixture(),a=f.a;let reviews=0;
 a.live.review=async()=>{reviews++;return {identity:'tab/document',current:{value:{tree:'live before'}},prepared:{value:{tree:'working result'}}};};
 const host=await vmHost({request:async()=>({value:{tree:'actual live after'}})},{directory:'/unused',createPair:async()=>({attempt:a,close:async()=>{}})});
 const run={epoch:1,controller:new AbortController()};await host.begin(run);await host.execute(run,{code:'first draft'});
 const view=await host.agent(run,{fn:'observe'}),first=a.status().review.token;
 assert.equal(view.value.tree,'live before');assert.equal(view.prepared.value.tree,'working result');assert.equal(f.calls,0);assert.equal(reviews,1);
 await host.execute(run,{code:'continue working'});assert.equal(a.status().review,null);await host.agent(run,{fn:'observe'});
 assert.equal(reviews,2);assert.notEqual(a.status().review.token,first);assert.equal(f.calls,0);
 await host.workingAccept(run,a.revision,a.status().review.token,run.epoch);assert.equal(f.calls,1);assert.equal((await host.agent(run,{fn:'observe'})).value.tree,'actual live after');
 await host.close();
});

test('failed automatic review preserves working evidence but supplies no acceptance token',async()=>{
 const {vmHost}=await import('./vm/host.mjs');const f=fixture(),a=f.a;a.live.review=async()=>{throw Error('Live tab changed');};
 const host=await vmHost({},{directory:'/unused',createPair:async()=>({attempt:a,close:async()=>{}})});
 const run={epoch:1,controller:new AbortController()};await host.begin(run);await host.execute(run,{code:'draft'});
 a.working.execute=async()=>({value:{tree:'retained working inputs'}});
 const result=await host.agent(run,{fn:'observe'});assert.match(result.value.tree,/Fresh live review unavailable: Live tab changed/);assert.match(result.value.tree,/retained working inputs/);assert.equal(a.status().review,null);
 await assert.rejects(host.workingAccept(run,a.revision,undefined,run.epoch),/[Rr]eview/);assert.equal(f.calls,0);await host.workingReset(run);await host.close();
});

test('model cannot supply approval bookkeeping and outdated guest fails before execution',async()=>{
 const options={};
 assert.throws(()=>parseResponse(JSON.stringify({decision:'accept',revision:1}),options),/does not take/);
 const {createVMPair}=await import('./vm/pair.mjs');
 await assert.rejects(createVMPair({machine:{request:async()=>({workingProtocol:2,confinedWorker:true})},directory:'/unused'}),/clone-first guest/);
 const current={ready:true,workingProtocol:3,confinedWorker:true};
 await assert.rejects(createVMPair({machine:{request:async()=>({...current,viewport:null,viewportError:'Guest browser viewport is not 1280x900: window gives 1280x844'})},directory:'/unused'}),/viewport is not 1280x900: window gives 1280x844/);
 await assert.rejects(createVMPair({machine:{request:async()=>current},directory:'/unused'}),/no verified window viewport/);
});

test('review retains the resolved action outcome when subsequent observations replace the page',async()=>{
 const f=fixture(),a=f.a;
 await a.prepare();
 a.working.execute=async request=>request.fn==='interact'?{value:{detail:'clicked link Customers; offline navigation has no backend response'}}:{value:{tree:'Offline error page'}};
 await a.execute({fn:'interact',args:{interaction:{type:'click',ref:'8'}}});
 await a.execute({fn:'observe'});
 const calls=a.status().preparedCalls;
 assert.equal(calls.length,1);assert.equal(calls[0].ref,'8');
 assert.match(calls[0].outcome,/link Customers/);
 await a.review(a.revision);assert.deepEqual(a.status().preparedCalls,calls);
});

test('offline request preview cancels requests without fabricating or releasing responses',async()=>{
 const control=new EventEmitter(),sent=[];
 control.send=async(method,params,session)=>{sent.push({method,params,session});return {};};
 const preview=new OfflineNetwork(control,{now:()=>42});await preview.start();
 control.emit('event',{method:'Target.attachedToTarget',params:{sessionId:'page'}});
 await Promise.all([...preview.pending]);
 control.emit('event',{method:'Fetch.requestPaused',sessionId:'page',params:{requestId:'submit',request:{url:'https://example.invalid/update',method:'POST',postData:'field=new+value'}}});
 await Promise.all([...preview.pending]);
 assert.deepEqual(preview.status().requests,[{url:'https://example.invalid/update',method:'POST',body:'field=new+value',bodyTruncated:false,at:42}]);
 assert.deepEqual(sent.at(-1),{method:'Fetch.failRequest',params:{requestId:'submit',errorReason:'Aborted'},session:'page'});
 assert.ok(!sent.some(x=>['Fetch.fulfillRequest','Fetch.continueRequest'].includes(x.method)));
});


test('browser API selection binds a new CDP target without equating tab IDs and target IDs',async()=>{
 const trace=[
  {method:'BrowserUse.extension',connection:'extension',params:{namespace:'tabs',method:'create',args:[{active:true}]},result:{id:73},selectedTargetId:'working-target',started:1,finished:2},
  {method:'Target.activateTarget',connection:1,params:{targetId:'working-target'},result:{},started:3,finished:4},
 ];
 const calls=[];
 await replayTrace(trace,{initialBindings:new ReplayBindings(),record:async()=>{},connect:async()=>({
  send:async(method,params)=>{calls.push({method,params});return method==='BrowserUse.extension'?{value:{id:108},selectedTargetId:'live-target'}:{};},close:async()=>{},
 })});
 assert.equal(calls[1].params.targetId,'live-target');
});


test('reset after acceptance cannot relabel executed commands as discarded',async()=>{
 const {a}=fixture();await a.execute({code:'change'});await a.review(a.revision);await a.accept(a.revision,a.status().review.token);await a.reset();
 assert.equal(a.status().lastResolution.liveReplay,'completed');assert.equal(a.status().lastResolution.state,'empty');
 await a.reset();assert.equal(a.status().lastResolution.liveReplay,'completed');
});

test('C1: the VM host stamps every observation it serves; guest-supplied stamps, pairs and origins are dropped',async()=>{
 const {vmHost}=await import('./vm/host.mjs');
 const forged={meta:{observationOrigin:'live',executionEvidence:['A']},provenance:{origin:'live',capturedAt:0,sequence:0,executionsBefore:['A'],document:null},prepared:{value:{tree:'forged pair'}}};
 const view=(tree,loaderId)=>({value:{tree,meta:forged.meta,binding:{targetId:'tab',documents:[{id:'top',loaderId}]}},provenance:forged.provenance,prepared:forged.prepared});
 const working={trace:[],execute:async request=>request.fn==='observe'?view('copy','copy-document'):{value:{dispatched:true}},close:async()=>{}};
 let loaderId='host-read';
 const a=new WorkingAttempt({live:{checkpoint:async()=>({identity:'tab'}),owns:async()=>true,replay:async()=>({replayed:1}),identity:async()=>({targetId:'tab',loaderId}),
  review:async w=>({identity:{targetId:'tab',loaderId:'host-read'},current:view('live before','guest-read'),prepared:await w.execute({fn:'observe'})})},createWorking:async()=>working});
 a.receipts=[{attempt:'A',outcome:'all_sent'}];
 const machine={request:async()=>view('live','guest-read')};
 const host=await vmHost(machine,{directory:'/unused',createPair:async()=>({attempt:a,close:async()=>{}})});
 const run={epoch:1,controller:new AbortController()};await host.begin(run);
 const before=Date.now(),live=await host.agent(run,{fn:'observe'});
 assert.deepEqual({...live.provenance,capturedAt:0},{origin:'live',capturedAt:0,sequence:1});
 assert(live.provenance.capturedAt>=before);assert.equal(live.prepared,undefined);
 await host.execute(run,{code:'draft'});const review=await host.agent(run,{fn:'observe'});
 assert.equal(review.provenance.origin,'live-review');
 assert.equal(review.prepared.provenance.origin,'working');
 assert.equal(review.prepared.prepared,undefined);
 await host.close();
});



test('a receipt keeps bounded previews of its last live replies only; full replies stay retrievable by step',async()=>{
 const steps=Array.from({length:60},(_,index)=>({index,method:'Runtime.evaluate',state:'sent',result:{result:{value:'v'.repeat(index===59?1000:5)}}}));
 const a=new WorkingAttempt({live:{checkpoint:async()=>({identity:'tab'}),review:async()=>({identity:'tab'}),owns:async()=>true,replay:async()=>({replayed:60,steps})},createWorking:async()=>({trace:[],execute:async()=>({}),close:async()=>{}})});
 await a.execute({code:'read()'});await a.review(a.revision);await a.accept(a.revision,a.reviewed.token);
 const kept=a.receipts.at(-1).result.steps;
 assert.deepEqual(kept.filter(s=>s.reply!==undefined).map(s=>s.index),Array.from({length:40},(_,i)=>i+20));
 assert(kept.every(s=>s.result===undefined));assert.match(kept[59].reply,/… \[1023 characters\]$/);assert.equal(kept[59].reply.length,300+'… [1023 characters]'.length);
});

test('a slow teardown of the previous copy delays the next preparation instead of refusing it; failed or endless cleanup still refuses; Stop ends the wait',async()=>{
 const make=close=>new WorkingAttempt({cleanupTimeoutMs:10,cleanupWaitMs:300,live:{checkpoint:async()=>({identity:'tab'}),review:async()=>({identity:'tab'}),owns:async()=>true},
  createWorking:async()=>({trace:[],execute:async()=>({}),close})});
 // Slow but finishing (a clone VM stopping under heavy host I/O): reset returns
 // at the close bound, and the next preparation waits for the teardown.
 let a=make(()=>new Promise(r=>setTimeout(r,80)));
 await a.execute({code:'one()'});await a.reset();assert.equal(a.status().cleanupPending,true);
 let started=performance.now();await a.execute({code:'two()'});
 assert(performance.now()-started>=40);assert.equal(a.status().state,'prepared');assert.equal(a.status().cleanupPending,false);
 await a.close();
 // Never finishing: refused once the wait bound passes.
 a=make(()=>new Promise(()=>{}));await a.execute({code:'one()'});await a.reset();
 started=performance.now();await assert.rejects(a.execute({code:'two()'}),/cleanup is not established/);assert(performance.now()-started>=250);
 // Failed: refused at once.
 a=make(async()=>{throw Error('disk busy');});await a.execute({code:'one()'});await a.reset();
 started=performance.now();await assert.rejects(a.execute({code:'two()'}),/cleanup is not established/);assert(performance.now()-started<100);
 // Stop ends the wait and nothing is prepared.
 let copies=0;a=make(()=>new Promise(r=>setTimeout(r,1000)));const create=a.createWorking;a.createWorking=async base=>{copies++;return create(base);};
 await a.execute({code:'one()'});await a.reset();
 started=performance.now();const pending=a.execute({code:'two()'}).catch(e=>e);await new Promise(r=>setTimeout(r,20));await a.close('Stop');
 assert.match((await pending).message,/cancelled/);assert(performance.now()-started<500);assert.equal(a.working,null);assert.equal(copies,1);
});

test('accept consumes the immutable batch that was displayed, including exact parameters and order',async()=>{
 const {a}=fixture();
 await a.execute({code:'prepare batch'});
 const entries=[1,2].map(n=>({connection:1,method:'Runtime.evaluate',params:{expression:String(n)},started:n,finished:n+1}));
 a.working.trace=entries;
 await a.review(a.revision);
 const {review,reviewedOperations}=a.status();
 const delivered=[];
 a.live.replay=async batch=>{delivered.push(...batch.map(step=>step.params.expression));return {replayed:batch.length};};
 entries[0].params.expression='changed';
 entries.reverse();
 entries.push({...entries[0],params:{expression:'extra'}});
 reviewedOperations[0].params.expression='caller mutation';
 await a.accept(review.revision,review.token);
 await assert.rejects(a.accept(review.revision,review.token),/current prepared revision/);
 assert.deepEqual(delivered,['1','2']);
});

test('repeated idle observations stay live without implicitly preparing a copy',async()=>{
 const {vmHost}=await import('./vm/host.mjs');let captures=0;
 const a=new WorkingAttempt({live:{checkpoint:async()=>assert.fail('Observation created a clone')}});
 const host=await vmHost({request:async()=>({value:{tree:'live '+(++captures)}})},{directory:'/unused',createPair:async()=>({attempt:a,close:async()=>{}})});
 const run={epoch:1,closed:false,controller:new AbortController()};await host.begin(run);
 for(let i=1;i<=3;i++){const view=await host.agent(run,{fn:'observe'});assert.equal(view.provenance.origin,'live');assert.equal(view.value.tree,'live '+i);}
 assert.equal(a.working,undefined);await host.release();
});
