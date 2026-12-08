import test from 'node:test';import assert from 'node:assert/strict';
import {replayTrace,ReplayBindings} from '../trace.mjs';


const trace=()=>[0,1,2].map(i=>({method:'step'+i,connection:1,params:{},started:i*2+1,finished:i*2+2,result:{}}));
test('known refusal reports the sent prefix and never sends the tail',async()=>{const sent=[];
 await assert.rejects(replayTrace(trace(),{initialBindings:new ReplayBindings(),record:async()=>{},connect:async()=>({send:async m=>{sent.push(m);return m==='step1'?{replayRefused:'covered'}:{};},close(){}})}),e=>{assert.equal(e.replay.outcome,'stopped');assert.equal(e.replay.sent,1);assert.deepEqual(e.replay.steps.map(s=>s.state),['sent','refused','unsent']);return true;});assert.deepEqual(sent,['step0','step1']);});
test('transport loss reports unknown delivery without retry',async()=>{let count=0;await assert.rejects(replayTrace(trace(),{initialBindings:new ReplayBindings(),record:async()=>{},connect:async()=>({send:async()=>{count++;throw Error('lost');},close(){}})}),e=>{assert.equal(e.replay.outcome,'uncertain');assert.deepEqual(e.replay.steps.map(s=>s.state),['unknown','unsent','unsent']);return true;});assert.equal(count,1);});

test('confirmed protocol failure stops; an absent reply stays uncertain',async()=>{
 const t=[{...trace()[0],error:'same error'}];
 const options=result=>({initialBindings:new ReplayBindings(),record:async()=>{},connect:async()=>({send:async()=>result,close(){}})});
 // The only step was delivered and answered with an error: nothing was left
 // unissued, so the receipt is all_sent with an acknowledged error, not stopped.
 await assert.rejects(replayTrace(t,options({replayProtocolError:'same error'})),e=>e.replay.outcome==='all_sent'&&e.replay.steps[0].delivery==='acknowledged-error'&&e.replay.steps[0].error==='same error');
 await assert.rejects(replayTrace([...t,trace()[1]],options({replayProtocolError:'same error'})),e=>e.replay.outcome==='stopped'&&e.replay.neverIssuedSteps.join()==='1');
 await assert.rejects(replayTrace(t,{...options(),connect:async()=>({send:async()=>{throw Error('same error');},close(){}})}),e=>e.replay.outcome==='uncertain');
});

test('stop invalidates pending preparation and disposes a late clone',async()=>{
 const {WorkingAttempt}=await import('../attempt.mjs');
 let release,closed=0,executed=0;
 const a=new WorkingAttempt({live:{checkpoint:async()=>({identity:{}})},createWorking:()=>new Promise(r=>release=r)});
 const pending=a.execute({fn:'interact'});await new Promise(r=>setImmediate(r));
 await a.close();release({close:async()=>closed++,execute:async()=>executed++});
 await assert.rejects(pending,/Preparation cancelled/);assert.equal(closed,1);assert.equal(executed,0);assert.equal(a.working,null);
});

test('stop cancels a guest request even when headers never arrive',async()=>{
 const http=await import('node:http');const {VirtualMachine}=await import('./machine.mjs');
 let arrived;const ready=new Promise(r=>arrived=r),server=http.createServer(()=>arrived());
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 const m=new VirtualMachine({});m.api='http://127.0.0.1:'+server.address().port;
 try{const pending=m.request('/execute',{});await ready;m.cancelRequests();await assert.rejects(pending,/cancelled/);assert.equal(m.requests.size,0);}
 finally{server.closeAllConnections();await new Promise(r=>server.close(r));}
});

test('renderer number reuse across documents cannot inherit old node authority',async()=>{
 const b=new ReplayBindings();b.scope('old').bind('backend',135,135);
 const named=id=>({backendDOMNodeId:id,role:{value:'textbox'},name:{value:'Search customers'}});
 const t=[{documentId:'new',sessionId:'s',connection:1,method:'inspect',params:{},result:{nodes:[named(135)]},started:1,finished:2},
  {documentId:'new',sessionId:'s',connection:1,method:'use',params:{backendNodeId:135},result:{},started:3,finished:4}];
 b.bind('session','s','live-s');const sent=[];
 await assert.rejects(()=>replayTrace(t,{initialBindings:b,record:async()=>{},connect:async()=>({document:async()=> 'live-new',send:async(m,p)=>{sent.push({m,p});return m==='inspect'?{nodes:[named(195)]}:{};},close(){}})}),/missing or ambiguous/);
 assert.deepEqual(sent.map(step=>step.m),['inspect']);assert.equal(b.scope('old').translate(135,'backendNodeId'),135);
 const c=new ReplayBindings();c.scope('a').bind('backend',1,11);c.scope('b').bind('backend',1,21);
 assert.equal(c.scope('a').translate(1,'backendNodeId'),11);assert.equal(c.scope('b').translate(1,'backendNodeId'),21);
 c.scope('a','s1').bind('node',1,31);c.scope('a','s2').bind('node',1,41);
 assert.equal(c.scope('a','s1').translate(1,'nodeId'),31);assert.equal(c.scope('a','s2').translate(1,'nodeId'),41);
});

test('coordinate input uses the reviewed coordinates even after live navigation',async()=>{
 const bindings=new ReplayBindings();bindings.bind('session','s','s');
 const entry={...trace()[0],method:'Input.dispatchMouseEvent',params:{type:'mouseMoved',x:8,y:19},documentId:'old',sessionId:'s'};
 const sent=[];
 await replayTrace([entry],{initialBindings:bindings,record:async()=>{},connect:async()=>({
   document:()=>assert.fail('coordinate input does not address a document-local handle'),
   send:async(method,params)=>{sent.push({method,params});return {};},close(){}})});
 assert.deepEqual(sent,[{method:entry.method,params:entry.params}]);
});

test('automatic identity providers are pruned only for the matching copied document',async()=>{
 const {executionTrace}=await import('../trace.mjs');const b=new ReplayBindings();b.scope('copied').bind('backend',42,42);
 const t=documentId=>[
  {documentId,sessionId:'s',observation:true,method:'Runtime.evaluate',params:{},result:{result:{objectId:'temporary'}},started:1,finished:2},
  {documentId,sessionId:'s',observation:true,method:'DOM.describeNode',params:{objectId:'temporary'},result:{node:{backendNodeId:42}},started:3,finished:4},
  {documentId,sessionId:'s',method:'DOM.setFileInputFiles',params:{backendNodeId:42,files:['/owned/upload.csv']},result:{},started:5,finished:6}];
 assert.equal(executionTrace(t('copied'),b).length,1);
 assert.equal(executionTrace(t('new-document'),b).length,3);
});
for(const mode of ['clean','unsupported','isolated-maintenance','disposable'])test('VM closure records '+mode+' guest shutdown without silently claiming a clean poweroff',async()=>{
 const {EventEmitter}=await import('node:events'),{VirtualMachine}=await import('./machine.mjs');
 const m=new VirtualMachine({isolated:mode==='isolated-maintenance'||mode==='disposable',disposable:mode==='disposable'}),calls=[];m.api='owned';
 const child=new EventEmitter();Object.assign(child,{pid:1,exitCode:null,signalCode:null,stdin:{end(){setImmediate(()=>{child.exitCode=0;child.emit('exit',0);});}},kill(){throw Error('Unexpected forced process kill');}});m.child=child;
 m.request=async()=>({clean:true});m.command=async op=>{calls.push(op);if(op==='shutdown'&&mode==='unsupported')throw Error('Old runner');return {state:0};};
 await m.close();assert.equal(m.guestStopped,['clean','isolated-maintenance'].includes(mode));assert.equal(calls.includes('stop'),!['clean','isolated-maintenance'].includes(mode));assert.equal(calls.includes('shutdown'),mode!=='disposable');
});

// Runtime.getProperties discovers fresh handles; match descriptor keys, not order.
test('replay binds new property handles by name and uses the live handle',async()=>{
 const property=(name,id)=>({name,value:{type:'object',objectId:id}});
 const t=[{...trace()[0],method:'Runtime.getProperties',params:{objectId:'clone-array'},result:{result:[property('0','clone-node'),property('1','clone-other')]}},
  {...trace()[1],method:'DOM.describeNode',params:{objectId:'clone-node'},result:{node:{backendNodeId:64}}}];
 const bindings=new ReplayBindings();bindings.bind('object','clone-array','live-array');const sent=[];
 const receipt=await replayTrace(t,{initialBindings:bindings,record:async()=>{},connect:async()=>({send:async(method,params)=>{sent.push({method,params});return method==='Runtime.getProperties'?{result:[property('1','live-other'),property('0','live-node')]}:{node:{backendNodeId:94}};},close(){}})});
 assert.equal(receipt.outcome,'all_sent');assert.deepEqual(sent.map(x=>x.params),[{objectId:'live-array'},{objectId:'live-node'}]);
});
for(const names of [[],['0','0']])test('missing or duplicate protocol property keys refuse binding: '+JSON.stringify(names),()=>{
 const b=new ReplayBindings();b.required=new Map([['object',new Set(['clone-node'])]]);
 assert.throws(()=>b.learn({result:[{name:'0',value:{objectId:'clone-node'}}]},{result:names.map((name,i)=>({name,value:{objectId:'live-'+i}}))}),/missing or ambiguous/);
 assert.throws(()=>b.translate({objectId:'clone-node'}),/Unmapped/);
});

test('application values never become protocol identities or get rewritten',async()=>{
 const literal={nodeId:12,objectId:'SKU-A',targetId:'order',nested:{sessionId:'term'}};
 const t=[{...trace()[0],method:'Runtime.evaluate',params:{expression:'rows'},result:{result:{type:'object',value:[literal]}}},
  {...trace()[1],method:'DOM.getDocument',params:{},result:{root:{nodeId:12}}},
  {...trace()[2],method:'DOM.querySelector',params:{nodeId:12,selector:'input'},result:{nodeId:13}}];
 const sent=[];const receipt=await replayTrace(t,{initialBindings:new ReplayBindings(),record:async()=>{},connect:async()=>({send:async(m,p)=>{sent.push(p);return m==='Runtime.evaluate'?t[0].result:m==='DOM.getDocument'?{root:{nodeId:42}}:{nodeId:43};},close(){}})});
 assert.equal(receipt.outcome,'all_sent');assert.equal(sent[2].nodeId,42);
 const b=new ReplayBindings();b.bind('object','clone','live');const params={objectId:'clone',arguments:[{value:literal},{objectId:'clone'}]};
 assert.deepEqual(b.translate(params),{objectId:'live',arguments:[{value:literal},{objectId:'live'}]});
 const {requiredIdentities,protocolEntries}=await import('../trace.mjs');assert.deepEqual([...requiredIdentities([{params}])],[['object',new Set(['clone'])]]);
 assert.deepEqual(protocolEntries({type:'object',value:literal,objectId:'handle'}),[['type','object'],['objectId','handle']]);
});
