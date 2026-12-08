// The execution journal as a protected, bounded, streaming record of facts.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {replayTrace,ReplayBindings} from './trace.mjs';
import {WorkingAttempt} from './attempt.mjs';
import * as journal from './journal.mjs';
const {executionJournal,readExecutionEvidence}=journal;

const temporary=async fn=>{const dir=await fs.mkdtemp(path.join(os.tmpdir(),'journal-integrity-'));try{return await fn(dir);}finally{await fs.rm(dir,{recursive:true,force:true});}};
const entry=(i,extra={})=>({connection:1,method:'Runtime.evaluate',params:{expression:String(i)},started:i*10+1,finished:i*10+2,replied:true,result:{},...extra});
const live=(send,trace)=>({live:{checkpoint:async()=>({identity:'doc'}),review:async()=>({identity:'doc'}),owns:async()=>true,replay:(t,working,options)=>replayTrace(t,{...options,initialBindings:new ReplayBindings(),connect:async()=>({send,close:async()=>{}})})},createWorking:async()=>({trace:structuredClone(trace),close:async()=>{}})});
const parse=async file=>(await fs.readFile(file,'utf8')).trim().split('\n').map(line=>JSON.parse(line));
// Run journal code in a separate process: the only honest test of an owner lock.
const child=(file,script,env={})=>new Promise((resolve,reject)=>{
 const p=spawn(process.execPath,['--input-type=module','-e',`const journal=await import(process.env.JOURNAL_MODULE);${script}`],{env:{...process.env,...env,JOURNAL:file,JOURNAL_MODULE:new URL('./journal.mjs',import.meta.url).href},stdio:['ignore','pipe','pipe']});
 let out='';p.stdout.on('data',d=>out+=d);p.stderr.on('data',d=>out+=d);p.on('error',reject);p.on('exit',code=>resolve({code,out}));
});

test('B4: reopening a 1,000-receipt journal is one bounded streaming scan',async t=>temporary(async dir=>{
 const file=path.join(dir,'attempts.jsonl'),lines=[];let seq=0;
 for(let i=0;i<1000;i++){
  const attempt='attempt-'+i,calls=[{type:'click',ref:String(i)},{type:'type',ref:'7',text:'value '+i}],endedAt=Date.now();
  const steps=[{index:0,method:'Input.dispatchMouseEvent',call:0},{index:1,method:'Input.insertText',call:1}];
  for(const event of [
   {kind:'prepared',attempt,revision:i*5+1,state:'prepared',view:'working',review:null,operations:0,unreconciled:null,base:{targetId:'T',loaderId:'L'+i}},
   {kind:'working-call',attempt,revision:i*5+2,state:'prepared',request:{fn:'interact',args:{interaction:calls[0]}},outcome:'clicked'},
   {kind:'review',attempt,revision:i*5+2,state:'prepared',view:'review',review:{token:'t'+i,revision:i*5+2,capturedAt:new Date().toISOString()}},
   {kind:'accept-intent',attempt,planned:true,preparedCalls:calls,review:{token:'t'+i},files:{trace:{path:`attempts/${attempt}/4-trace.json`,sha256:'0'.repeat(64),bytes:250000}}},
   {kind:'replay-plan',attempt,total:2,steps},
   {kind:'replay-intent',attempt,index:0,method:steps[0].method},{kind:'replay-result',attempt,index:0,method:steps[0].method,result:{}},
   {kind:'replay-intent',attempt,index:1,method:steps[1].method},{kind:'replay-result',attempt,index:1,method:steps[1].method,result:{}},
   {kind:'accepted',attempt,state:'accepted',endedAt,lastResolution:{action:'accept',attempt,state:'accepted',liveReplay:'completed',outcome:'all_sent',total:2,issued:2,acknowledged:2,uncertainSteps:[],neverIssuedSteps:[],calls,result:{replayed:2,total:2,sent:2,steps:steps.map(s=>({...s,state:'sent',delivery:'acknowledged'})),outcome:'all_sent'},endedAt}},
   {kind:'reset',attempt,state:'empty',reconciled:null,lastResolution:{action:'reset',attempt,state:'cleared',liveReplay:'completed',calls}},
  ])lines.push(journal.serializeRecord(++seq,event));
 }
 await fs.writeFile(file,lines.join(''));
 const bytes=(await fs.stat(file)).size,heap=process.memoryUsage().heapUsed,started=performance.now();
 const opened=await journal.openExecutionJournal(file);
 const ms=performance.now()-started,grown=process.memoryUsage().heapUsed-heap;
 try{
  t.diagnostic(`${lines.length} records, ${bytes} bytes, opened in ${ms.toFixed(0)} ms, heap +${(grown/1048576).toFixed(1)} MiB`);
  assert.equal(opened.damage,null);assert.equal(opened.facts.receipts.length,1000);
  assert.equal(new Set(opened.facts.receipts.map(r=>r.attempt)).size,1000);
  assert(ms<1000,`opening 1,000 receipts took ${ms} ms`);
  assert(grown<64*1024*1024,`opening grew the heap by ${grown} bytes`);
  assert(Math.max(...lines.map(l=>Buffer.byteLength(l)))<4096,'a fixture record is unexpectedly large');
  // The writer continues the sequence after the last record.
  await opened.record({kind:'next'});assert.equal((await parse(file)).at(-1).seq,seq+1);
 }finally{await opened.close();}
}));

test('B4: records stay bounded; the working trace and large replies are stored once beside the journal',()=>temporary(async dir=>{
 const file=path.join(dir,'attempts.jsonl'),record=executionJournal(file),big='x'.repeat(300*1024);
 const trace=[entry(0,{result:{data:big}}),entry(1)];
 const a=new WorkingAttempt({record,...live(async(method,params)=>params.expression==='0'?{data:big+'live'}:{},trace)});
 await a.prepare();await a.review(a.revision);await a.accept(a.revision,a.reviewed.token);
 const text=await fs.readFile(file,'utf8'),records=text.trim().split('\n').map(line=>JSON.parse(line));
 for(const line of text.trim().split('\n'))assert(Buffer.byteLength(line)<=70*1024,`a ${JSON.parse(line).kind} record is ${Buffer.byteLength(line)} bytes`);
 const intent=records.find(r=>r.kind==='accept-intent');
 assert.equal(intent.trace,undefined);assert.match(intent.files.trace.path,/^attempts[/\\]/);
 const stored=await journal.storedField(file,intent,'trace');
 assert.equal(stored.length,2);assert.equal(stored[0].result.data.length,big.length);
 const reply=records.find(r=>r.kind==='replay-result'&&r.index===0);
 assert.equal(reply.result,undefined);assert.equal(reply.files.result.bytes,Buffer.byteLength(JSON.stringify({data:big+'live'})));
 assert.equal((await readExecutionEvidence(file,a.id,0)).response.data,big+'live');
 // A damaged side file is not silently returned as evidence.
 await fs.writeFile(path.join(dir,reply.files.result.path),JSON.stringify({data:'tampered'}));
 await assert.rejects(readExecutionEvidence(file,a.id,0),/does not match its digest/);
}));

for(const change of ['deleted','replaced'])test(`B4: a ${change} journal file is detected before the next append`,()=>temporary(async dir=>{
 const file=path.join(dir,'attempts.jsonl'),record=executionJournal(file);
 await record({kind:'first'});
 if(change==='deleted')await fs.rm(file);else{await fs.writeFile(file+'.other','{"kind":"impostor"}\n');await fs.rename(file+'.other',file);}
 await assert.rejects(record({kind:'replay-intent',index:0}),/deleted or replaced/);
 // The writer stays poisoned: no later intent passes it, whatever the path names now.
 if(change==='deleted')await fs.writeFile(file,'');
 await assert.rejects(record({kind:'replay-intent',index:1}));
 assert.equal(await fs.readFile(file,'utf8'),change==='deleted'?'':'{"kind":"impostor"}\n');
}));

test('B4: a journal deleted during acceptance stops it before anything is sent',()=>temporary(async dir=>{
 const file=path.join(dir,'attempts.jsonl'),sent=[];
 const a=new WorkingAttempt({record:executionJournal(file),cleanupTimeoutMs:10,...live(async method=>{sent.push(method);return {};},[entry(0)])});
 await a.prepare();await a.review(a.revision);await fs.rm(file);
 await assert.rejects(a.accept(a.revision,a.reviewed.token),/deleted or replaced/);
 assert.equal(sent.length,0);assert.equal(a.receipts.at(-1)?.outcome,'nothing_sent');
}));

test('B4: two processes cannot both append; closing releases ownership',()=>temporary(async dir=>{
 const file=path.join(dir,'attempts.jsonl'),opened=await journal.openExecutionJournal(file);
 await opened.record({kind:'owned'});
 const intruder=await child(file,`try{await journal.executionJournal(process.env.JOURNAL)({kind:'intruder'});console.log('appended');}catch(e){console.log('refused: '+e.message);}`);
 assert.match(intruder.out,new RegExp(`refused: .*owned by process ${process.pid}`));
 await opened.close();
 const next=await child(file,`const j=await journal.openExecutionJournal(process.env.JOURNAL);await j.record({kind:'next owner'});await j.close();console.log('appended');`);
 assert.match(next.out,/appended/);
 assert.deepEqual((await parse(file)).map(r=>r.kind),['owned','next owner']);
}));

test('B4: a lock left by a dead process is taken over, and the takeover is journaled',()=>temporary(async dir=>{
 const file=path.join(dir,'attempts.jsonl');
 const dead=await child(file,`await journal.executionJournal(process.env.JOURNAL)({kind:'before crash'});console.log('pid '+process.pid);process.exit(0);`);
 const pid=Number(dead.out.match(/pid (\d+)/)?.[1]);
 await fs.access(file+'.lock');
 const opened=await journal.openExecutionJournal(file);
 try{
  await opened.record({kind:'after takeover'});
  const records=await parse(file);
  assert.deepEqual(records.map(r=>r.kind),['before crash','journal-owner-takeover','after takeover']);
  assert.equal(records[1].previous.pid,pid);assert.deepEqual(records.map(r=>r.seq),[1,2,3]);
 }finally{await opened.close();}
}));

for(const damage of ['flipped','missing'])test(`B4: a ${damage} record is reported with its sequence numbers and refuses further executions`,()=>temporary(async dir=>{
 const file=path.join(dir,'attempts.jsonl'),writer=await journal.openExecutionJournal(file);
 for(let i=1;i<=5;i++)await writer.record({kind:'working-call',attempt:'A',request:{code:'step '+i}});
 await writer.close();
 const lines=(await fs.readFile(file,'utf8')).split('\n');
 if(damage==='flipped')lines[2]=lines[2].replace('step 3','step 8');else lines.splice(2,1);
 const damaged=Buffer.from(lines.join('\n'));await fs.writeFile(file,damaged);
 const opened=await journal.openExecutionJournal(file);
 try{
  assert.equal(opened.damage,`Execution history damaged between seq 2 and 4: ${damage==='flipped'?'checksum mismatch':'records 3 to 3 missing'} (line 3)`);
  await assert.rejects(opened.record({kind:'replay-intent'}),/damaged between seq 2 and 4/);
  assert((await fs.readFile(file)).equals(damaged),'the damaged file was modified');
  // As the VM pair does: the attempt refuses executions over damaged history.
  const a=journal.applyRecovery(new WorkingAttempt({record:opened.record,...live(async()=>({}),[])}),opened.facts);a.persistenceError=opened.damage;
  await assert.rejects(a.prepare(),/damaged between seq 2 and 4/);
 }finally{await opened.close();}
}));

test('B4: multibyte UTF-8 before a torn tail does not shift the repair point',()=>temporary(async dir=>{
 const file=path.join(dir,'attempts.jsonl');
 const first=Buffer.from(journal.serializeRecord(1,{kind:'accept-intent',attempt:'A',note:'Renée — café'}));
 await fs.writeFile(file,Buffer.concat([first,Buffer.from('{"kind":"replay-int')]));
 await executionJournal(file)({kind:'next'});
 const bytes=await fs.readFile(file);
 assert(bytes.subarray(0,first.length).equals(first),'the record before the torn tail changed');
 const rest=bytes.subarray(first.length).toString('utf8').trim().split('\n');
 assert.equal(rest.length,1);assert.equal(JSON.parse(rest[0]).kind,'next');
}));

test('B4: a slow stop record is not labelled a persistence failure; a failed one is',async()=>{
 const run=record=>replayTrace([entry(0),entry(1)],{initialBindings:new ReplayBindings(),cleanupMs:5,record,connect:async()=>({send:async(m,p)=>p.expression==='1'?{replayRefused:'covered'}:{},close:async()=>{}})}).catch(e=>e);
 const slow=await run(async e=>{if(e.kind==='replay-stopped')await new Promise(r=>setTimeout(r,50));});
 assert.equal(slow.replay.outcome,'stopped');assert.equal(slow.replay.persistenceError,undefined);
 const failed=await run(async e=>{if(e.kind==='replay-stopped')throw Error('No space left on device');});
 assert.equal(failed.replay.persistenceError,'No space left on device');
});

test('records without sequence numbers and checksums are rejected, not migrated',()=>temporary(async dir=>{
 const file=path.join(dir,'attempts.jsonl'),original=JSON.stringify({kind:'accepted',attempt:'A'})+'\n';
 await fs.writeFile(file,original);
 const opened=await journal.openExecutionJournal(file);
 try{assert.match(opened.damage,/sequence number missing or invalid/);await assert.rejects(opened.record({kind:'prepared',attempt:'B'}),/history damaged/);}finally{await opened.close();}
 assert.equal(await fs.readFile(file,'utf8'),original);
}));

// SIGKILL right after each durable record of a two-step execution, in a real
// child process; the browser logs every delivery outside the journal.
const killedExecution=`
 const fs=await import('node:fs');const {WorkingAttempt}=await import(process.env.ATTEMPT_MODULE);const {replayTrace,ReplayBindings}=await import(process.env.TRACE_MODULE);
 const opened=await journal.openExecutionJournal(process.env.JOURNAL);let count=0;
 const record=async e=>{await opened.record(e);if(++count===Number(process.env.BOUNDARY))process.kill(process.pid,'SIGKILL');};
 const entry=i=>({connection:1,method:'Runtime.evaluate',params:{expression:String(i)},started:i*10+1,finished:i*10+2,replied:true,result:{}});
 const send=async(method,params)=>{const fd=fs.openSync(process.env.SENT,'a');fs.writeSync(fd,params.expression+'\\n');fs.fsyncSync(fd);fs.closeSync(fd);return {};};
 const a=new WorkingAttempt({record,live:{checkpoint:async()=>({identity:'doc'}),review:async()=>({identity:'doc'}),owns:async()=>true,replay:(t,w,o)=>replayTrace(t,{...o,initialBindings:new ReplayBindings(),connect:async()=>({send,close:async()=>{}})})},createWorking:async()=>({trace:[entry(0),entry(1)],execute:async()=>({}),close:async()=>{}})});
 await a.execute({code:'two steps'});await a.review(a.revision);await a.accept(a.revision,a.reviewed.token);await opened.close();console.log('completed');`;
test('B4: killing the process at every record boundary never duplicates a delivery, and recovery tells the truth',async()=>{
 const outcomes=[];
 for(let boundary=1;boundary<=11;boundary++)await temporary(async dir=>{
  const file=path.join(dir,'attempts.jsonl'),sentLog=path.join(dir,'sent.log');
  const run=await child(file,killedExecution,{BOUNDARY:String(boundary),SENT:sentLog,ATTEMPT_MODULE:new URL('./attempt.mjs',import.meta.url).href,TRACE_MODULE:new URL('./trace.mjs',import.meta.url).href});
  assert.equal(boundary===11,/completed/.test(run.out),run.out);
  const sent=(await fs.readFile(sentLog,'utf8').catch(()=>'')).split('\n').filter(Boolean).map(Number);
  assert.equal(new Set(sent).size,sent.length,'a step was delivered twice');
  const opened=await journal.openExecutionJournal(file);
  try{
   assert.equal(opened.damage,null);
   // A completed execution keeps its steps under result, others under replay.
   const receipt=opened.facts.receipts[0],steps=(receipt?.replay??receipt?.result)?.steps??[];outcomes.push(receipt?.outcome??null);
   for(const step of steps){
    if(step.delivery==='acknowledged')assert(sent.includes(step.index),`boundary ${boundary}: an acknowledged step was never delivered`);
    if(step.delivery==='never-issued')assert(!sent.includes(step.index),`boundary ${boundary}: a step recovered as never issued was delivered`);
   }
   for(const index of sent)assert(steps.some(s=>s.index===index&&['acknowledged','no-reply'].includes(s.delivery)),`boundary ${boundary}: delivered step ${index} is not in the receipt`);
   // Nothing is retried: an uncertain or partial execution blocks new work until reconciled.
   const a=journal.applyRecovery(new WorkingAttempt({record:opened.record,live:{checkpoint:async()=>({identity:'doc'})},createWorking:async()=>({trace:[],close:async()=>{}})}),opened.facts);
   await a.prepare();assert.equal(a.state,'prepared');await a.close();
  }finally{await opened.close();}
 });
 assert.deepEqual(outcomes,[null,null,null,'nothing_sent','nothing_sent','uncertain','stopped','uncertain','all_sent','all_sent','all_sent']);
});

test('B1/B2/B4: the VM pair restores receipts, refuses over damage and records an abandoned preparation',()=>temporary(async dir=>{
 const {restoreAttempt}=await import('./vm/pair.mjs');
 const file=path.join(dir,'attempts.jsonl');let opened=await journal.openExecutionJournal(file);
 // A crash mid-execution, then a preparation the next process never ended.
 for(const event of [{kind:'accept-intent',attempt:'A',planned:true,preparedCalls:[]},{kind:'replay-plan',attempt:'A',total:1,steps:[{index:0,method:'Runtime.evaluate'}]},{kind:'replay-intent',attempt:'A',index:0,method:'Runtime.evaluate'},{kind:'replay-result',attempt:'A',index:0,method:'Runtime.evaluate',result:{value:'live'}},{kind:'prepared',attempt:'B'}])await opened.record(event);
 await opened.close();
 opened=await journal.openExecutionJournal(file);
 try{
  const a=await restoreAttempt(new WorkingAttempt({record:opened.record}),opened);
  assert.deepEqual(a.receipts.map(r=>[r.attempt,r.outcome,r.recovered]),[['A','all_sent',true]]);
  assert.equal((await opened.evidence('A',0)).response.value,'live');
  assert.deepEqual((await parse(file)).at(-1),{...(await parse(file)).at(-1),kind:'discarded',attempt:'B',cause:'the process ended before acceptance'});
 }finally{await opened.close();}
 // Damage: the restored attempt refuses executions and the file is preserved.
 const lines=(await fs.readFile(file,'utf8')).split('\n');lines[1]=lines[1].replace('Runtime','Rantime');await fs.writeFile(file,lines.join('\n'));
 opened=await journal.openExecutionJournal(file);
 try{
  const a=await restoreAttempt(new WorkingAttempt({record:opened.record,live:{checkpoint:async()=>({identity:'doc'})},createWorking:async()=>({trace:[],close:async()=>{}})}),opened);
  assert.match(a.status().persistenceError,/damaged between seq 1 and 3/);await assert.rejects(a.prepare(),/damaged/);
 }finally{await opened.close();}
}));
