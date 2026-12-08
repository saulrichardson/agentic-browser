import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {replayTrace,ReplayBindings} from './trace.mjs';
import {WorkingAttempt} from './attempt.mjs';
import {executionJournal,foldExecution,applyRecovery,openExecutionJournal,storedField,serializeRecord} from './journal.mjs';
const entry=(i=0)=>({connection:1,method:'Runtime.evaluate',params:{expression:'1'},started:i*2+1,finished:i*2+2,result:{}});
const never=()=>new Promise(()=>{});
for(const phase of ['connect','document','intent','send','result','close'])test('bounded execution with permanently pending '+phase,async()=>{
 const sent=[];let closes=0;
 const trace=[{...entry(),...(phase==='document'?{documentId:'doc',params:{objectId:'object'}}:{})},entry(1)];
 const options={timeoutMs:25,cleanupMs:10,initialBindings:new ReplayBindings(),record:async e=>{if(e.kind===`replay-${phase}`)await never();},connect:async()=>{if(phase==='connect')await never();return {document:async()=>phase==='document'?never():'doc',send:async()=>{sent.push(1);return phase==='send'?never():{};},close:async()=>{closes++;if(phase==='close')await never();}};}};
 options.initialBindings.scope('doc').bind('object','object','object');
 const start=performance.now();let receipt;try{receipt=await replayTrace(trace,options);}catch(e){receipt=e.replay;}
 assert(performance.now()-start<500);assert(receipt);
 if(phase==='send'){assert.equal(receipt.outcome,'uncertain');assert.equal(sent.length,1);}
 if(['connect','document','intent'].includes(phase))assert.equal(sent.length,0);
 if(phase==='result')assert.equal(sent.length,1);
});
test('late remote reply cannot mutate a returned uncertain receipt or issue a suffix',async()=>{
 let release;const pending=new Promise(r=>release=r),sent=[];
 let receipt;try{await replayTrace([entry(),entry(1)],{initialBindings:new ReplayBindings(),timeoutMs:15,cleanupMs:5,record:async()=>{},connect:async()=>({send:async()=>{sent.push(1);return pending;},close:never})});}catch(e){receipt=e.replay;}
 const frozen=JSON.stringify(receipt);release({result:{value:'late'}});await new Promise(r=>setTimeout(r,10));assert.equal(JSON.stringify(receipt),frozen);assert.equal(sent.length,1);assert.equal(receipt.steps[0].state,'unknown');
});
test('abort while connecting closes the eventual connection without dispatch',async()=>{
 const controller=new AbortController();let release,closed=0,sent=0;const pending=new Promise(r=>release=r);
 const run=replayTrace([entry()],{initialBindings:new ReplayBindings(),signal:controller.signal,timeoutMs:100,cleanupMs:5,record:async()=>{},connect:()=>pending}).catch(e=>e.replay);
 await new Promise(r=>setImmediate(r));controller.abort();assert.equal((await run).outcome,'nothing_sent');release({send:()=>sent++,close:()=>closed++});await new Promise(r=>setImmediate(r));assert.equal(sent,0);assert.equal(closed,1);
});
for(const ending of ['torn','complete-without-newline'])test('restart repairs '+ending+' before appending',async()=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'segment-journal-'));try{const file=path.join(dir,'events');await fs.writeFile(file,ending==='torn'?serializeRecord(1,{kind:'accept-intent',attempt:'A'})+'{"incomplete":':serializeRecord(1,{kind:'accepted'}).trimEnd());const journal=await openExecutionJournal(file);assert.equal(journal.damage,null);assert((await fs.readFile(file,'utf8')).endsWith('\n'));await journal.record({kind:'next'});await journal.close();const events=(await fs.readFile(file,'utf8')).trim().split('\n').map(JSON.parse);assert.equal(events.length,2);assert.equal(events[1].kind,'next');}finally{await fs.rm(dir,{recursive:true,force:true});}
});
test('interior journal corruption refuses recovery and preserves the file',async()=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'segment-journal-'));try{const file=path.join(dir,'events'),text=serializeRecord(1,{kind:'first'})+'BAD\n'+serializeRecord(3,{kind:'last'});await fs.writeFile(file,text);const journal=await openExecutionJournal(file);assert.match(journal.damage,/damaged between seq 1 and 3: unreadable record \(line 2\)/);await assert.rejects(journal.record({kind:'next'}),/damaged/);await journal.close();assert.equal(await fs.readFile(file,'utf8'),text);}finally{await fs.rm(dir,{recursive:true,force:true});}
});
test('journal write failure poisons later intents even after the directory becomes available',async()=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'segment-journal-'));try{const folder=path.join(dir,'missing'),file=path.join(folder,'events'),record=executionJournal(file);await assert.rejects(record({kind:'first'}));await fs.mkdir(folder);await assert.rejects(record({kind:'replay-intent'}));await assert.rejects(fs.stat(file));}finally{await fs.rm(dir,{recursive:true,force:true});}
});

for(const kind of ['protocol','javascript'])test('a previously expected '+kind+' failure does not authorize dependent work',async()=>{
 const result=kind==='protocol'?{replayProtocolError:'expected'}:{exceptionDetails:{text:'expected'}},sent=[];
 const trace=[{...entry(),error:'expected',result},entry(1)];
 await assert.rejects(replayTrace(trace,{initialBindings:new ReplayBindings(),record:async()=>{},connect:async()=>({send:async()=>{sent.push(1);return result;},close:async()=>{}})}));assert.equal(sent.length,1);
});
for(const phase of ['intent','terminal','cleanup'])test('attempt remains bounded and preserves facts when '+phase+' never finishes',async()=>{
 let sends=0;
 const a=new WorkingAttempt({recordTimeoutMs:15,cleanupTimeoutMs:10,record:async e=>{if(phase==='intent'&&e.kind==='accept-intent'||phase==='terminal'&&e.kind==='accepted')await never();},live:{checkpoint:async()=>({identity:'doc'}),review:async()=>({identity:'doc'}),owns:async()=>true,replay:async()=>{sends++;return {outcome:'all_sent',sent:1,steps:[{index:0,state:'sent'}]};}},createWorking:async()=>({trace:[],execute:async()=>({}),close:phase==='cleanup'?never:async()=>{}})});
 await a.prepare();await a.review(a.revision);const start=performance.now();try{await a.accept(a.revision,a.reviewed.token);}catch{}
 assert(performance.now()-start<500);assert.equal(sends,phase==='intent'?0:1);assert.equal(a.receipts.length,1);assert.equal(a.receipts[0].outcome,phase==='intent'?'nothing_sent':'all_sent');await assert.rejects(a.prepare());
});
test('concurrent large durable records remain separate without serializing commands',async()=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'segment-journal-'));try{const file=path.join(dir,'events'),record=executionJournal(file);await Promise.all(Array.from({length:4},(_,i)=>record({kind:'replay-result',index:i,payload:String(i).repeat(1024*1024)})));const records=(await fs.readFile(file,'utf8')).trim().split('\n').map(JSON.parse);assert.deepEqual(records.map(e=>e.index),[0,1,2,3]);
 // Each bulk payload is stored once beside the journal and read back by digest.
 for(const e of records){assert.equal(e.payload,undefined);assert.equal(await storedField(file,e,'payload'),String(e.index).repeat(1024*1024));}}finally{await fs.rm(dir,{recursive:true,force:true});}
});
test('many segments recover each execution once without copying history into every event',async()=>{
 const events=[];const a=new WorkingAttempt({record:async e=>events.push(structuredClone(e)),live:{checkpoint:async()=>({identity:'doc'}),review:async()=>({identity:'doc'}),owns:async()=>true,replay:async()=>({outcome:'all_sent',sent:1,steps:[{index:0,state:'sent'}]})},createWorking:async()=>({trace:[],close:async()=>{}})});
 for(let i=0;i<20;i++){await a.prepare();await a.review(a.revision);await a.accept(a.revision,a.reviewed.token);await a.reset();}
 assert.equal(a.receipts.length,20);assert(events.every(e=>!e.receipts));const restored=applyRecovery(new WorkingAttempt({}),foldExecution(events));assert.equal(restored.receipts.length,20);assert.equal(new Set(restored.receipts.map(r=>r.attempt)).size,20);
});
test('independent adapters sharing one journal share its serialization authority',async()=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'segment-journal-'));try{const file=path.join(dir,'events'),a=executionJournal(file),b=executionJournal(file);await Promise.all([a({kind:'result',payload:'A'.repeat(1024*1024)}),b({kind:'intent',index:1}),a({kind:'result',payload:'B'.repeat(1024*1024)})]);const records=(await fs.readFile(file,'utf8')).trim().split('\n').map(JSON.parse);assert.deepEqual(records.map(e=>e.kind),['result','intent','result']);}finally{await fs.rm(dir,{recursive:true,force:true});}
});
test('closing the attempt revokes its in-flight dispatch authority even without a caller signal',async()=>{
 let issued;const dispatched=new Promise(r=>issued=r),sent=[];
 const a=new WorkingAttempt({cleanupTimeoutMs:10,live:{checkpoint:async()=>({identity:'doc'}),review:async()=>({identity:'doc'}),owns:async()=>true,replay:(trace,working,options)=>replayTrace(trace,{...options,cleanupMs:5,initialBindings:new ReplayBindings(),connect:async()=>({send:async()=>{sent.push(1);issued();return never();},close:never})})},createWorking:async()=>({trace:[entry(),entry(1)],close:async()=>{}})});
 await a.prepare();await a.review(a.revision);const result=a.accept(a.revision,a.reviewed.token).catch(e=>e.replay);await dispatched;await a.close();const receipt=await result;assert.equal(receipt.outcome,'uncertain');assert.equal(sent.length,1);assert.equal(receipt.steps[1].state,'unsent');
});
for(const phase of ['abort','transport'])test('non-Error '+phase+' failures still preserve delivery facts',async()=>{
 const controller=new AbortController();if(phase==='abort')controller.abort('caller stopped');
 await assert.rejects(replayTrace([entry()],{signal:controller.signal,initialBindings:new ReplayBindings(),record:async()=>{},connect:async()=>({send:async()=>{throw 'reply lost';},close:async()=>{}})}),e=>e instanceof Error&&e.replay.outcome===(phase==='abort'?'nothing_sent':'uncertain'));
});
test('execution evidence retrieves live replies across restart and rejects copy results or missing replies',async()=>{
 const {readExecutionEvidence}=await import('./journal.mjs');const dir=await fs.mkdtemp(path.join(os.tmpdir(),'segment-evidence-'));
 try{const file=path.join(dir,'events'),record=executionJournal(file);
 await record({kind:'accept-intent',attempt:'A'});await record({kind:'replay-result',attempt:'A',index:0,method:'Runtime.evaluate',result:{value:'actual A'}});await record({kind:'accepted',attempt:'A'});
 await record({kind:'working-call',attempt:'B',index:0,result:{value:'counterfactual B'}});await record({kind:'accept-intent',attempt:'B'});await record({kind:'replay-intent',attempt:'B',index:0});
 assert.equal((await readExecutionEvidence(file,'A',0)).response.value,'actual A');await assert.rejects(readExecutionEvidence(file,'B',0),/No recorded live response/);
 await record({kind:'replay-result',attempt:'B',index:0,method:'Runtime.evaluate',result:{value:'actual B'}});assert.equal((await readExecutionEvidence(file,'B',0)).response.value,'actual B');await assert.rejects(readExecutionEvidence(file,'A',1));await assert.rejects(readExecutionEvidence(file,'A',-1));
 }finally{await fs.rm(dir,{recursive:true,force:true});}
});
for(const kind of ['protocol','javascript'])test('known '+kind+' failure stops overlapping dispatch before a stalled result journal',async()=>{
 const sent=[],result=kind==='protocol'?{replayProtocolError:'known failure'}:{exceptionDetails:{text:'known failure'}};
 const trace=[{...entry(),started:1,finished:100},{...entry(1),started:2,finished:101}];
 await assert.rejects(replayTrace(trace,{initialBindings:new ReplayBindings(),timeoutMs:30,cleanupMs:5,record:async event=>{if(event.kind==='replay-result')await never();},connect:async()=>({send:async()=>{sent.push(1);return result;},close:async()=>{}})}));
 assert.equal(sent.length,1,'An already known execution failure allowed suffix dispatch while logging');
});
test('a malformed newline-terminated final record is corruption, not a torn append',async()=>{
 const {readExecutionEvidence}=await import('./journal.mjs');const dir=await fs.mkdtemp(path.join(os.tmpdir(),'segment-corruption-'));
 try{const file=path.join(dir,'events'),text=JSON.stringify({kind:'replay-result',attempt:'A',index:0,result:{value:'actual'}})+'\nBROKEN\n';await fs.writeFile(file,text);
 const journal=await openExecutionJournal(file);assert.match(journal.damage??'',/damaged/);await journal.close();assert.equal(await fs.readFile(file,'utf8'),text);await assert.rejects(readExecutionEvidence(file,'A',0));
 }finally{await fs.rm(dir,{recursive:true,force:true});}
});
