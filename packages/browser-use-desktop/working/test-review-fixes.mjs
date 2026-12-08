// Fixes from the independent review of the receipts phase (C1, C2, I1, minors).
// New API is reached through the module namespace so this file also runs
// against the reviewed commit, where those tests fail.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {replayTrace,ReplayBindings} from './trace.mjs';
import {WorkingAttempt} from './attempt.mjs';
import * as journal from './journal.mjs';
import * as pair from './vm/pair.mjs';

const temporary=async fn=>{const dir=await fs.mkdtemp(path.join(os.tmpdir(),'review-fixes-'));try{return await fn(dir);}finally{await fs.rm(dir,{recursive:true,force:true});}};
const parse=async file=>(await fs.readFile(file,'utf8')).trim().split('\n').map(line=>JSON.parse(line));
// A long method name stands in for many steps: it puts the plan and the
// terminal record over the 64 KiB inline limit with few fsyncs.
const LONG='Runtime.evaluate'+'.x'.repeat(1500);
const entry=(i,extra={})=>({connection:1,method:'Runtime.evaluate',params:{expression:String(i)},started:i*2+1,finished:i*2+2,replied:true,result:{},...extra});
const live=({send,trace,owns=async()=>true})=>({live:{checkpoint:async()=>({identity:'doc'}),review:async()=>({identity:'doc'}),owns,replay:(t,w,options)=>replayTrace(t,{...options,initialBindings:new ReplayBindings(),connect:async()=>({send,close:async()=>{}})})},createWorking:async()=>({trace:structuredClone(trace),execute:async()=>({value:{detail:'prepared'}}),close:async()=>{}})});
const restored=async file=>{const opened=await journal.openExecutionJournal(file);const a=journal.applyRecovery(new WorkingAttempt({record:opened.record,live:{checkpoint:async()=>({identity:'doc'})},createWorking:async()=>({trace:[],close:async()=>{}})}),opened.facts);if(opened.damage)a.persistenceError=opened.damage;return {opened,a};};
// Cut a copy of the journal (and its side files) after its nth record, as a
// process killed at that record boundary leaves it.
const crashedCopy=async(dir,records)=>{const copy=dir+'-crash';await fs.cp(dir,copy,{recursive:true});const file=path.join(copy,'attempts.jsonl'),lines=(await fs.readFile(file,'utf8')).split('\n');await fs.writeFile(file,lines.slice(0,records).join('\n')+'\n');await fs.rm(file+'.lock',{force:true});return file;};

// C1: recovery reads what the writer stored beside the journal.
test('C1: a crash mid-replay in a segment whose plan is stored beside the journal reads back as k of n, not nothing sent',()=>temporary(async dir=>{
 const file=path.join(dir,'attempts.jsonl'),opened=await journal.openExecutionJournal(file),sent=[];
 const trace=Array.from({length:40},(_,i)=>entry(i,{method:LONG}));
 const a=new WorkingAttempt({record:opened.record,...live({send:async(method,params)=>{sent.push(params.expression);return {};},trace})});
 await a.prepare();await a.review(a.revision);await a.accept(a.revision,a.reviewed.token);await opened.close();
 const records=await parse(file),plan=records.find(r=>r.kind==='replay-plan');
 assert.equal(plan.steps,undefined,'the plan was expected to be stored beside the journal');assert(plan.files.steps.bytes>64*1024);
 assert.equal(records.at(-1).lastResolution,undefined,'the terminal resolution was expected beside the journal');
 // The complete journal keeps its receipt.
 let r=await restored(file);
 try{assert.equal(r.opened.damage,null);assert.deepEqual(r.a.receipts.map(x=>[x.outcome,x.total]),[['all_sent',40]]);assert.equal(r.a.lastResolution.outcome,'all_sent');}finally{await r.opened.close();}
 // Killed right after step 12's result was durable: 13 delivered, 27 never issued.
 const resultIndex=records.findIndex(x=>x.kind==='replay-result'&&x.index===12);
 r=await restored(await crashedCopy(dir,resultIndex+1));
 try{
  const receipt=r.a.receipts[0];
  assert.deepEqual([receipt.outcome,receipt.issued,receipt.total,receipt.neverIssuedSteps.length],['stopped',13,40,27]);
  assert.equal(r.a.working,undefined);
 }finally{await r.opened.close();await fs.rm(dir+'-crash',{recursive:true,force:true});}
}));

test('C1: large resolutions and prepared calls are read back after restart',()=>temporary(async dir=>{
 const file=path.join(dir,'attempts.jsonl'),opened=await journal.openExecutionJournal(file),text='x'.repeat(70*1024);
 const a=new WorkingAttempt({record:opened.record,...live({send:async(method,params)=>params.expression==='1'?{replayRefused:'Target covered'}:{},trace:[entry(0),entry(1)]})});
 await a.execute({fn:'interact',args:{interaction:{type:'type',ref:'7',text}}});await a.review(a.revision);
 await assert.rejects(a.accept(a.revision,a.reviewed.token),/covered/);const id=a.id;
 await opened.close();
 const records=await parse(file);
 assert(records.find(r=>r.kind==='stopped').files?.lastResolution,'the terminal resolution was expected beside the journal');
 assert(records.find(r=>r.kind==='accept-intent').files?.preparedCalls,'the prepared calls were expected beside the journal');
 const r=await restored(file);
 try{
  assert.equal(r.opened.damage,null);
  const receipt=r.a.receipts.find(x=>x.attempt===id);
  assert.equal(receipt?.outcome,'stopped');assert.equal(receipt.calls[0].text.length,text.length);
  assert.equal(r.a.working,undefined);
  await r.a.reset();
 }finally{await r.opened.close();}
 const again=await restored(file);
 try{assert.equal(again.a.receipts[0].calls[0].text.length,text.length);}finally{await again.opened.close();}
}));

test('C1: a side file recovery needs is damage when missing or altered; bulk it never reads is not',()=>temporary(async dir=>{
 const file=path.join(dir,'attempts.jsonl'),opened=await journal.openExecutionJournal(file);
 const a=new WorkingAttempt({record:opened.record,...live({send:async()=>({}),trace:Array.from({length:40},(_,i)=>entry(i,{method:LONG}))})});
 await a.prepare();await a.review(a.revision);await a.accept(a.revision,a.reviewed.token);await opened.close();
 const records=await parse(file),plan=records.find(r=>r.kind==='replay-plan'),terminal=records.at(-1),intent=records.find(r=>r.kind==='accept-intent');
 const side=reference=>path.join(dir,reference.path),bytes=await fs.readFile(file);
 // The working trace is bulk recovery never reads: losing it is not damage.
 await fs.rm(side(intent.files.trace));
 let r=await restored(file);try{assert.equal(r.opened.damage,null);assert.equal(r.a.receipts.length,1);}finally{await r.opened.close();}
 // A missing terminal resolution is damage at that record; the file is preserved.
 const resolution=await fs.readFile(side(terminal.files.lastResolution));await fs.rm(side(terminal.files.lastResolution));
 r=await restored(file);
 try{
  assert.equal(r.opened.damage,`Execution history damaged between seq ${terminal.seq-1} and the end: stored lastResolution of record ${terminal.seq} is missing (line ${records.length})`);
  await assert.rejects(r.a.prepare(),/damaged/);assert((await fs.readFile(file)).equals(bytes),'the journal was modified');
 }finally{await r.opened.close();}
 await fs.writeFile(side(terminal.files.lastResolution),resolution);
 // An altered plan is damage too, named by its record.
 const steps=side(plan.files.steps);await fs.writeFile(steps,(await fs.readFile(steps,'utf8')).replace('"index":3','"index":9'));
 r=await restored(file);
 try{assert.match(r.opened.damage,new RegExp(`between seq ${plan.seq-1} and ${plan.seq+1}: stored steps of record ${plan.seq} is unreadable: .*does not match its digest`));}finally{await r.opened.close();}
}));

// SIGKILL at boundaries of a segment whose plan and terminal record are
// stored beside the journal, in a real child process.
const child=(script,env)=>new Promise((resolve,reject)=>{
 const p=spawn(process.execPath,['--input-type=module','-e',`const journal=await import(process.env.JOURNAL_MODULE);${script}`],{env:{...process.env,...env,JOURNAL_MODULE:new URL('./journal.mjs',import.meta.url).href,ATTEMPT_MODULE:new URL('./attempt.mjs',import.meta.url).href,TRACE_MODULE:new URL('./trace.mjs',import.meta.url).href},stdio:['ignore','pipe','pipe']});
 let out='';p.stdout.on('data',d=>out+=d);p.stderr.on('data',d=>out+=d);p.on('error',reject);p.on('exit',(code,signal)=>resolve({code,signal,out}));
});
const killedLongExecution=`
 const fs=await import('node:fs');const {WorkingAttempt}=await import(process.env.ATTEMPT_MODULE);const {replayTrace,ReplayBindings}=await import(process.env.TRACE_MODULE);
 const opened=await journal.openExecutionJournal(process.env.JOURNAL);let count=0;
 const record=async e=>{await opened.record(e);if(++count===Number(process.env.BOUNDARY))process.kill(process.pid,'SIGKILL');};
 const entry=i=>({connection:1,method:process.env.METHOD,params:{expression:String(i)},started:i*2+1,finished:i*2+2,replied:true,result:{}});
 const send=async(method,params)=>{const fd=fs.openSync(process.env.SENT,'a');fs.writeSync(fd,params.expression+'\\n');fs.fsyncSync(fd);fs.closeSync(fd);return {};};
 const a=new WorkingAttempt({record,live:{checkpoint:async()=>({identity:'doc'}),review:async()=>({identity:'doc'}),owns:async()=>true,replay:(t,w,o)=>replayTrace(t,{...o,initialBindings:new ReplayBindings(),connect:async()=>({send,close:async()=>{}})})},createWorking:async()=>({trace:Array.from({length:30},(_,i)=>entry(i)),execute:async()=>({}),close:async()=>{}})});
 await a.execute({code:'thirty steps'});await a.review(a.revision);await a.accept(a.revision,a.reviewed.token);await opened.close();console.log('completed');`;
test('C1: SIGKILL inside a segment whose plan and terminal record are stored beside the journal recovers the truth',async()=>{
 // Records: prepared 1, working-call 2, review 3, accept-intent 4, plan 5, intent i 6+2i, result i 7+2i, terminal 66.
 const cases=[[5,'nothing_sent',0],[20,'uncertain',8],[21,'stopped',8],[65,'all_sent',30],[66,'all_sent',30],[0,'all_sent',30]];
 for(const [boundary,expected,issued]of cases)await temporary(async dir=>{
  const file=path.join(dir,'attempts.jsonl'),sentLog=path.join(dir,'sent.log');
  const run=await child(killedLongExecution,{JOURNAL:file,SENT:sentLog,BOUNDARY:String(boundary),METHOD:LONG});
  assert.equal(boundary===0,/completed/.test(run.out),run.out);
  const sent=(await fs.readFile(sentLog,'utf8').catch(()=>'')).split('\n').filter(Boolean).map(Number);
  assert.equal(new Set(sent).size,sent.length,'a step was delivered twice');
  const r=await restored(file);
  try{
   assert.equal(r.opened.damage,null);
   const receipt=r.a.receipts[0];assert.equal(receipt?.outcome,expected,`boundary ${boundary}`);
   if(expected!=='nothing_sent')assert.equal(receipt.issued,issued,`boundary ${boundary}`);
   const steps=(receipt.replay??receipt.result)?.steps??[];
   for(const step of steps)if(step.delivery==='never-issued')assert(!sent.includes(step.index),`boundary ${boundary}: step ${step.index} recovered as never issued was delivered`);
   for(const index of sent)assert(steps.some(s=>s.index===index&&['acknowledged','no-reply'].includes(s.delivery)),`boundary ${boundary}: delivered step ${index} is not in the receipt`);
   assert.equal(r.a.working,undefined);
  }finally{await r.opened.close();}
 });
});

// C2: one owner, held by the kernel.
test('C2: processes started together after a crash never both own the journal',()=>temporary(async dir=>{
 const file=path.join(dir,'attempts.jsonl');
 const owner=name=>`try{const j=await journal.openExecutionJournal(process.env.JOURNAL);await new Promise(r=>setTimeout(r,250));await j.record({kind:'${name}-1'});await j.record({kind:'${name}-2'});await j.close();console.log('${name} appended');}catch(e){console.log('${name} refused: '+e.message);}`;
 for(let round=0;round<4;round++){
  // The previous owner dies holding the journal.
  await child(`await journal.executionJournal(process.env.JOURNAL)({kind:'before crash ${round}'});process.kill(process.pid,'SIGKILL');`,{JOURNAL:file});
  const [a,b]=await Promise.all([child(owner('A'),{JOURNAL:file}),child(owner('B'),{JOURNAL:file})]);
  const appended=[a,b].filter(r=>/appended/.test(r.out)).length;
  assert.equal(appended,1,`round ${round}: ${a.out.trim()} | ${b.out.trim()}`);
  assert.match([a,b].find(r=>/refused/.test(r.out)).out,/owned by process \d+; refusing a second writer/);
 }
 const records=await parse(file);
 assert.deepEqual(records.map(r=>r.seq),records.map((_,i)=>i+1),'two owners interleaved sequence numbers');
 // Each owner that died holding the journal is recorded by the next one.
 assert.equal(records.filter(r=>r.kind==='journal-owner-takeover').length,4);
 const r=await restored(file);try{assert.equal(r.opened.damage,null);}finally{await r.opened.close();}
}));

test('C2: two spellings of one journal path share one writer instead of taking it over',()=>temporary(async dir=>{
 const alias=dir+'-alias';await fs.symlink(dir,alias);
 try{
  const first=await journal.openExecutionJournal(path.join(dir,'attempts.jsonl')),second=await journal.openExecutionJournal(path.join(alias,'attempts.jsonl'));
  await first.record({kind:'first'});await second.record({kind:'second'});await first.record({kind:'first again'});
  await second.close();await first.close();
  assert.deepEqual((await parse(path.join(dir,'attempts.jsonl'))).map(r=>`${r.seq} ${r.kind}`),['1 first','2 second','3 first again']);
 }finally{await fs.rm(alias,{force:true});}
}));

test('C2: without a kernel lock an existing lock is refused, never taken over',()=>temporary(async dir=>{
 const lockFile=path.join(dir,'attempts.jsonl.lock');
 const held=await journal.acquireLock(lockFile,{kernel:false});
 await assert.rejects(journal.acquireLock(lockFile,{kernel:false}),/never taken over/);
 // Even a lock whose holder is gone stays refused until an operator removes it.
 await held.handle.close();
 await assert.rejects(journal.acquireLock(lockFile,{kernel:false}),/never taken over/);
 await fs.rm(lockFile);const next=await journal.acquireLock(lockFile,{kernel:false});await journal.releaseLock(next);
 await assert.rejects(fs.access(lockFile));
}));

// I1: closing fences the writer; the pair closes the attempt first.
test('I1: after close a late append is refused without scanning, repairing or writing',()=>temporary(async dir=>{
 const file=path.join(dir,'attempts.jsonl'),opened=await journal.openExecutionJournal(file);
 await opened.record({kind:'owned by the first pair'});const late=opened.record;await opened.close();
 // A new owner is in the middle of an append: its bytes must survive a late writer.
 const inflight=journal.serializeRecord(2,{kind:'replay-intent',attempt:'B',index:0,method:'Input.dispatchMouseEvent'});
 await fs.appendFile(file,inflight.slice(0,40));const before=await fs.readFile(file);
 await assert.rejects(late({kind:'accepted',attempt:'A'}),/closed/);
 assert((await fs.readFile(file)).equals(before),'a closed writer changed the journal');
}));

test('I1: closing the pair during an acceptance still writes its terminal record before the journal closes',()=>temporary(async dir=>{
 const file=path.join(dir,'attempts.jsonl'),opened=await journal.openExecutionJournal(file);let inFlight;const sending=new Promise(r=>inFlight=r);
 const a=new WorkingAttempt({record:opened.record,cleanupTimeoutMs:10,...live({send:async(method,params)=>{if(params.expression==='1'){inFlight();return new Promise(()=>{});}return {};},trace:[entry(0),entry(1)]})});
 await a.prepare();await a.review(a.revision);
 const accepting=a.accept(a.revision,a.reviewed.token).catch(e=>e);await sending;
 let browserClosed=false;await pair.closeOwned({attempt:a,journal:opened,browser:{close:async()=>{browserClosed=true;}}});
 const error=await accepting;assert.match(error.message,/ownership ended/);assert(browserClosed);
 assert.equal(a.receipts.at(-1).outcome,'uncertain');assert.equal(a.receipts.at(-1).persistenceError,undefined);
 assert.equal((await parse(file)).at(-1).kind,'uncertain','the terminal record was not written');
}));

// Minor fixes.
test('M1: an observation first seen at review time does not mark the last call afterLoss',async()=>{
 let loss=null;const working={trace:[],close:async()=>{},
  async refreshTrace(){for(const entry of this.trace)if(loss!==null&&entry.started>loss)entry.afterLoss=true;},
  async execute(){this.trace.push(entry(0,{started:10,finished:11}),entry(1,{started:12,finished:13}));await this.refreshTrace();return {value:{detail:'clicked'}};}};
 const a=new WorkingAttempt({createWorking:async()=>working,live:{checkpoint:async()=>({identity:'doc'}),review:async()=>{loss=20;working.trace.push(entry(2,{started:30,finished:31,observation:true}));return {identity:'doc'};}}});
 await a.execute({fn:'interact',args:{interaction:{type:'click',ref:'1'}}});
 await a.review(a.revision);
 assert.equal(a.status().preparedCalls[0].afterLoss,undefined,'every command of the call started before the loss');
 assert.equal(working.trace[2].call,undefined);
});

test('M2: a recovered execution that sent nothing keeps its recovered mark and is not called a refusal',()=>{
 const recovered=journal.applyRecovery(new WorkingAttempt({}),journal.foldExecution([{kind:'accept-intent',attempt:'A',planned:true,preparedCalls:[]},{kind:'replay-plan',attempt:'A',total:2,steps:[{index:0,method:'x'},{index:1,method:'y'}]}]));
 const receipt=recovered.receipts[0];
 assert.equal(receipt.outcome,'nothing_sent');assert.equal(receipt.recovered,true);assert.match(receipt.warning,/No command was retried/);assert.equal(receipt.refused,undefined);
});

test('replay ignores incidental elapsed time and keeps explicit waits',async()=>{
 const sent=[];const trace=[entry(0,{started:0,finished:1}),{connection:'wait',method:'BrowserUse.wait',params:{milliseconds:20},started:100000,finished:100020,replied:true,result:{}},entry(2,{started:200000,finished:200001})];
 const start=performance.now();
 const result=await replayTrace(trace,{initialBindings:new ReplayBindings(),timeoutMs:1000,record:async()=>{},connect:async()=>({send:async method=>{sent.push(method);return {};},close:async()=>{}})});
 assert.equal(result.outcome,'all_sent');assert.equal(sent.length,2);assert(performance.now()-start>=20);
});

test('M8: a failed side-file write leaves no temporary file, and a journal replaced during a record fails that record',()=>temporary(async dir=>{
 const file=path.join(dir,'attempts.jsonl'),record=journal.executionJournal(file);
 await record({kind:'first',attempt:'A'});
 // The side file's path is taken by a directory, so its rename fails.
 await fs.mkdir(path.join(dir,'attempts','A','2-payload.json'),{recursive:true});
 await assert.rejects(record({kind:'big',attempt:'A',payload:'x'.repeat(70*1024)}));
 assert.deepEqual((await fs.readdir(path.join(dir,'attempts','A'))).filter(name=>name.endsWith('.tmp')),[]);
 // The journal is replaced while a record is being written: that record fails.
 const second=path.join(dir,'second.jsonl'),writer=journal.executionJournal(second);await writer({kind:'first'});
 const mkdir=fs.mkdir;fs.mkdir=async(...args)=>{fs.mkdir=mkdir;await fs.rename(second,second+'.moved');await fs.writeFile(second,'');return mkdir(...args);};
 try{await assert.rejects(writer({kind:'replay-intent',attempt:'B',index:0,payload:'y'.repeat(70*1024)}),/deleted or replaced/);}finally{fs.mkdir=mkdir;}
}));
