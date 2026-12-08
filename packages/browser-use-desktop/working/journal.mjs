import fs from 'node:fs/promises';
import path from 'node:path';
import {createReadStream,realpathSync,constants} from 'node:fs';
import {createHash,randomUUID} from 'node:crypto';
import {receiptFacts,receiptOf} from './trace.mjs';

// The execution journal: one append-only JSONL file of durable facts.
// - One serialized writer per file per process, holding the file open for its
//   life; a kernel-held owner lock keeps other processes from appending.
// - Every record carries a monotonic seq and a sha256 over its content, so a
//   gap, a duplicate or a flipped bit is reported, never silently skipped.
// - Records are bounded: any field larger than INLINE_LIMIT, and the working
//   trace always, is stored once in a side file next to the journal and
//   referenced by path, digest and size.
// - Reading streams line by line on bytes; only an incomplete final record is
//   repairable, and it is cut at its exact byte offset.
const INLINE_LIMIT=64*1024;
const SUM=Buffer.from(',"sum":"'),SUFFIX_BYTES=SUM.length+64+2;
const sha256=data=>createHash('sha256').update(data).digest('hex');
const writers=new Map();

function serialize(seq,event){
  const {sum,...content}=event;
  const body=JSON.stringify(Object.assign({seq,at:new Date().toISOString()},content,{seq}));
  return body.slice(0,-1)+',"sum":"'+sha256(body)+'"}\n';
}
// Exported for building journal fixtures in tests.
export const serializeRecord=serialize;
function verify(bytes){
  let event;try{event=JSON.parse(bytes.toString('utf8'));}catch{return {error:'unreadable record'};}
  if(!event||typeof event!=='object'||Array.isArray(event))return {error:'unreadable record'};
  if(!Number.isSafeInteger(event.seq)||event.seq<1)return {event,error:'sequence number missing or invalid'};
  const end=bytes.length-SUFFIX_BYTES;
  if(typeof event.sum!=='string'||end<1||!bytes.subarray(end,end+SUM.length).equals(SUM))return {event,error:'checksum missing'};
  if(sha256(Buffer.concat([bytes.subarray(0,end),Buffer.from('}')]))!==event.sum)return {event,error:'checksum mismatch'};
  delete event.sum;return {event};
}
// Lines as bytes with their byte offsets. An invalid UTF-8 byte cannot shift
// an offset; the final segment is reported as incomplete when unterminated.
async function* lines(file){
  const stream=createReadStream(file,{highWaterMark:1<<20});
  let pending=[],offset=0;
  try{
    for await(const chunk of stream){
      let from=0;
      for(let end=chunk.indexOf(10);end!==-1;end=chunk.indexOf(10,from)){
        const bytes=pending.length?Buffer.concat([...pending,chunk.subarray(from,end)]):chunk.subarray(from,end);
        pending=[];yield {bytes,offset,complete:true};
        offset+=bytes.length+1;from=end+1;
      }
      if(from<chunk.length)pending.push(chunk.subarray(from));
    }
    if(pending.length)yield {bytes:Buffer.concat(pending),offset,complete:false};
  }finally{stream.destroy();}
}

// Fields recovery folds. When one was stored beside the journal it is read
// back and verified before folding; one that cannot be read is damage, never
// an absent fact. Bulk recovery never reads (the working trace, live replies,
// network lists) stays on disk.
const folded=['steps','preparedCalls','loss','lastResolution'];
async function materialize(file,event){
  for(const field of folded){
    if(event[field]!==undefined||!event.files?.[field])continue;
    try{event[field]=await storedField(file,event,field);}
    catch(error){return `stored ${field} of record ${event.seq} ${error.code==='ENOENT'?'is missing':'is unreadable: '+error.message}`;}
  }
  return null;
}

// One streaming pass: verify continuity and checksums, hand each readable
// record to the caller, and locate a torn tail. Damage is reported with the
// sequence numbers that bound it; reading continues for the facts after it.
async function scan(file,onEvent=()=>{}){
  let lastSeq=0,damage=null,tail=null,line=0;
  try{await fs.access(file);}catch(error){if(error.code==='ENOENT')return {lastSeq,damage,tail};throw error;}
  for await(const {bytes,offset,complete}of lines(file)){
    line++;if(!bytes.length)continue;
    let checked;try{checked=verify(bytes);}catch(error){checked={error:'record too large to read: '+error.message};}
    const {event,error}=checked;
    if(!complete&&error==='unreadable record'){tail={offset,torn:true};break;}
    const problem=error??(event.seq!==lastSeq+1?(event.seq>lastSeq+1?`records ${lastSeq+1} to ${event.seq-1} missing`:`sequence ${event.seq} repeated or out of order`):null);
    if(problem){
      if(!damage)damage={after:lastSeq,reason:`${problem} (line ${line})`};
      // A readable record with a known sequence ends the damaged span.
      if(!error){damage.before??=event.seq;lastSeq=event.seq;onEvent(event);}
      continue;
    }
    lastSeq=event.seq;
    const unreadable=await materialize(file,event);
    if(unreadable){if(!damage)damage={after:event.seq-1,reason:`${unreadable} (line ${line})`};continue;}
    if(damage)damage.before??=event.seq;
    onEvent(event);
    if(!complete)tail={offset:offset+bytes.length,newline:true};
  }
  return {lastSeq,tail,damage:damage&&`Execution history damaged between seq ${damage.after} and ${damage.before??'the end'}: ${damage.reason}`};
}
async function repair(file,{tail}){
  if(!tail)return;
  const handle=await fs.open(file,'r+');
  try{
    if(tail.torn)await handle.truncate(tail.offset);
    // A complete final record still needs its delimiter before the next append.
    else await handle.write(Buffer.from('\n'),0,1,tail.offset);
    await handle.sync();
  }finally{await handle.close();}
}

// The owner lock. Where the kernel offers it (O_EXLOCK on macOS and the BSDs)
// it is an exclusive lock taken atomically with open and held for the
// journal's life: a second process gets EAGAIN, and the kernel releases a dead
// owner's lock, so there is no stale lock to take over. The lock file is only
// its anchor and is never removed (removing it would let two processes lock two
// different files). Its content says whether the previous owner released it;
// an owner that ended without releasing is journaled.
// Without a kernel lock (Linux) the fallback is conservative: the lock file is
// created exclusively and an existing one is refused, never taken over; an
// operator removes it after checking that no process owns the journal.
const O_EXLOCK=['darwin','freebsd','openbsd','netbsd','dragonfly'].includes(process.platform)?0x20:0;
export async function acquireLock(lockFile,{kernel=O_EXLOCK!==0}={}){
  const mine={pid:process.pid,acquiredAt:new Date().toISOString()};
  let handle,previous=null;
  if(kernel){
    try{handle=await fs.open(lockFile,constants.O_RDWR|constants.O_CREAT|O_EXLOCK|constants.O_NONBLOCK,0o600);}
    catch(error){
      if(error.code!=='EAGAIN'&&error.code!=='EWOULDBLOCK')throw error;
      // The owner fills the file just after locking it; read it once more if empty.
      const read=()=>fs.readFile(lockFile,'utf8').then(JSON.parse).catch(()=>null);
      const holder=await read()??await new Promise(r=>setTimeout(r,50)).then(read);
      throw Error(`Execution journal ${lockFile.slice(0,-5)} is owned by process ${holder?.pid??'unknown'}; refusing a second writer`);
    }
    try{
      const earlier=await handle.readFile('utf8').then(JSON.parse).catch(()=>null);
      if(earlier&&!earlier.released)previous=earlier;
      await handle.truncate(0);await handle.write(JSON.stringify(mine),0);await handle.sync();
    }catch(error){await handle.close();throw error;}
  }else{
    try{handle=await fs.open(lockFile,'wx',0o600);}
    catch(error){
      if(error.code!=='EEXIST')throw error;
      throw Error(`Execution journal ${lockFile.slice(0,-5)} has a lock file and this system offers no kernel lock: another process may own it. It is never taken over; remove ${lockFile} only after checking that no process owns this journal`);
    }
    try{await handle.writeFile(JSON.stringify(mine));await handle.sync();}catch(error){await handle.close();throw error;}
  }
  const {ino,dev}=await handle.stat({bigint:true});
  return {lockFile,handle,kernel,ino,dev,previous};
}
export async function releaseLock(lock){
  if(!lock)return;
  try{
    if(lock.kernel){await lock.handle.truncate(0);await lock.handle.write(JSON.stringify({released:true,pid:process.pid,releasedAt:new Date().toISOString()}),0);}
    else{const named=await fs.stat(lock.lockFile,{bigint:true}).catch(()=>null);if(named?.ino===lock.ino&&named.dev===lock.dev)await fs.rm(lock.lockFile,{force:true});}
  }finally{await lock.handle.close();}
}

async function syncDirectory(directory){
  const handle=await fs.open(directory,'r');try{await handle.sync();}finally{await handle.close();}
}
async function writeDurably(file,text){
  const created=await fs.mkdir(path.dirname(file),{recursive:true});
  const temporary=`${file}.${randomUUID()}.tmp`;
  try{
    const handle=await fs.open(temporary,'w',0o600);
    try{await handle.writeFile(text);await handle.sync();}finally{await handle.close();}
    await fs.rename(temporary,file);
  }catch(error){await fs.rm(temporary,{force:true});throw error;}
  for(let directory=path.dirname(file);;directory=path.dirname(directory)){await syncDirectory(directory);if(!created||directory===path.dirname(created))break;}
}
// Bulk goes next to the journal, once, under its attempt: the record keeps
// path, digest and size. The working trace is always bulk.
const component=id=>/^[A-Za-z0-9_-]{1,128}$/.test(String(id))?String(id):sha256(String(id)).slice(0,32);
async function externalize(state,event,seq){
  let stored=null;const kept={...event};
  for(const [field,value]of Object.entries(event)){
    if(field==='kind'||value===undefined)continue;
    const text=JSON.stringify(value);
    if(text===undefined||field!=='trace'&&Buffer.byteLength(text)<=INLINE_LIMIT)continue;
    const relative=path.join('attempts',component(event.attempt??'journal'),`${seq}-${field}.json`);
    await writeDurably(path.join(state.directory,relative),text);
    delete kept[field];(stored??={})[field]={path:relative,sha256:sha256(text),bytes:Buffer.byteLength(text)};
  }
  return stored?{...kept,files:{...kept.files,...stored}}:kept;
}
// Read a field back, inline or from its verified side file.
export async function storedField(file,event,field){
  if(event[field]!==undefined||!event.files?.[field])return event[field];
  const reference=event.files[field],text=await fs.readFile(path.join(path.dirname(path.resolve(file)),reference.path),'utf8');
  if(sha256(text)!==reference.sha256)throw Error(`stored ${field} of record ${event.seq} does not match its digest`);
  return JSON.parse(text);
}

// Writers are keyed by the journal's real path: two spellings of one file
// (macOS /var and /private/var) share one writer.
const canonical=file=>{file=path.resolve(file);try{return path.join(realpathSync(path.dirname(file)),path.basename(file));}catch{return file;}};
function writerState(file){
  file=canonical(file);
  let state=writers.get(file);
  if(!state){state={file,directory:path.dirname(file),tail:Promise.resolve(),handle:null,nextSeq:1,lock:null,poisoned:null,closed:false,refs:0};writers.set(file,state);}
  return state;
}
async function openHandle(state,{lastSeq}){
  state.handle=await fs.open(state.file,'a',0o600);
  state.identity=await state.handle.stat({bigint:true});state.nextSeq=lastSeq+1;
  await syncDirectory(state.directory);
}
// The file this writer holds must still be the journal, and its owner lock ours.
async function checkIdentity(state){
  const missing=error=>{if(error.code==='ENOENT')return null;throw error;};
  const [named,held,lock]=await Promise.all([fs.stat(state.file,{bigint:true}).catch(missing),state.handle.stat({bigint:true}),fs.stat(state.lock.lockFile,{bigint:true}).catch(missing)]);
  if(!named||held.nlink===0n||named.ino!==held.ino||named.dev!==held.dev)throw Error('Execution journal file was deleted or replaced; refusing to append without its history');
  if(!lock||lock.ino!==state.lock.ino||lock.dev!==state.lock.dev)throw Error('Execution journal ownership was lost: its lock file was removed or replaced');
}
// Ownership comes first: nothing is scanned, repaired or written without it.
async function own(state){
  state.lock??=await acquire(state);
  const scanned=await scan(state.file);
  if(scanned.damage)throw Error(scanned.damage);
  await repair(state.file,scanned);await openHandle(state,scanned);
  await recordEndedOwner(state);
}
const acquire=state=>acquireLock(state.file+'.lock');
async function recordEndedOwner(state){
  if(!state.lock.previous)return;
  const previous=state.lock.previous;state.lock.previous=null;
  await append(state,{kind:'journal-owner-takeover',previous,cause:'the previous owner ended without releasing the journal'});
}
async function append(state,event){
  // A closed journal stays closed: a late append through any record function
  // made earlier is refused before it can scan, repair or write.
  if(state.closed)throw Error('Execution journal closed');
  if(state.poisoned)throw state.poisoned;
  try{
    if(!state.handle)await own(state);
    await checkIdentity(state);
    const line=serialize(state.nextSeq,await externalize(state,event,state.nextSeq));
    await state.handle.writeFile(line);await state.handle.sync();
    // The record is durable only if the path still names the file it went to.
    await checkIdentity(state);
    state.nextSeq++;
  }catch(error){
    // A failed append poisons the writer: later dispatch intents cannot pass it.
    state.poisoned=error instanceof Error?error:Error(String(error));throw state.poisoned;
  }
}
// One owner serializes complete durable records, independently of browser concurrency.
export function executionJournal(file) {
  const state=writerState(file);
  return event=>{const task=state.tail.then(()=>append(state,event));state.tail=task.catch(()=>{});return task;};
}
async function release(state){
  if(--state.refs>0)return;
  await state.tail;state.closed=true;
  if(writers.get(state.file)===state)writers.delete(state.file);
  await state.handle?.close();state.handle=null;
  const lock=state.lock;state.lock=null;await releaseLock(lock);
}

// Open for recovery and appending: take the owner lock, stream and verify the
// history once while folding its facts, repair a torn tail. Damage leaves the
// file untouched and the writer refusing, with the damaged span reported.
export async function openExecutionJournal(file,{recoveredAt=Date.now()}={}){
  const state=writerState(file);state.refs++;
  let facts,damage=null;
  const opening=state.tail.then(async()=>{
    if(state.closed)throw Error('Execution journal closed');
    state.lock??=await acquire(state);
    const fold=new ExecutionFold({recoveredAt}),scanned=await scan(state.file,event=>fold.add(event));
    if(scanned.damage){damage=scanned.damage;facts={receipts:[],lastResolution:null,abandoned:null};state.poisoned??=Error('Execution journal unavailable: '+damage);return;}
    facts=fold.finish();
    if(!state.handle){await repair(state.file,scanned);await openHandle(state,scanned);await recordEndedOwner(state);}
  });
  state.tail=opening.catch(()=>{});
  try{await opening;}catch(error){await release(state);throw error;}
  let closed=false;
  return {file:state.file,facts,damage,record:executionJournal(file),evidence:(attempt,step)=>readExecutionEvidence(file,attempt,step),async close(){if(!closed){closed=true;await release(state);}}};
}

const terminals=new Set(['accepted','stopped','uncertain','refused']);
const lifecycle=new Set(['prepared','accept-intent','reset','discarded',...terminals]);
export const liveReplayOf={uncertain:'uncertain',all_sent:'completed',stopped:'partial',nothing_sent:'not_started'};
const stateOf={uncertain:'uncertain',all_sent:'accepted',stopped:'stopped',nothing_sent:'stopped'};

// An execution whose own terminal record is missing (crash, lost writer) is
// rebuilt from its durable facts only: the plan, then the intents and results
// recorded under the same attempt id and step index. Nothing is retried.
function rebuild(attempt,execution,recoveredAt){
  const {intent,plan,intents,results}=execution;
  const planned=new Map((plan?.steps??[]).map(step=>[step.index,step]));
  if(!plan&&(intents.size||results.size))throw Error('Replay records require a preceding plan');
  const indices=[...planned.keys()];
  const steps=indices.map(index=>{
    const result=results.get(index),sent=intents.get(index);
    const error=result?.refused??result?.error??(result?.result?.exceptionDetails?'Browser execution exception':result?.result?.replayProtocolError);
    return {...(planned.get(index)??{index,method:(sent??result).method}),state:result?.refused?'refused':result?'sent':sent?'unknown':'unsent',...(error?{error}:{}),...(result?.differs?{differs:true}:{})};
  });
  const facts=receiptFacts(steps,plan?.total??null);
  const outcome=facts.outcome;
  return {action:'accept',attempt,state:stateOf[outcome],liveReplay:liveReplayOf[outcome],outcome,
   total:facts.total,issued:facts.issued,acknowledged:facts.acknowledged,uncertainSteps:facts.uncertainSteps,neverIssuedSteps:facts.neverIssuedSteps,
   acknowledgedSteps:facts.steps.filter(s=>s.state==='sent').map(s=>s.index),unknownSteps:facts.uncertainSteps,
   replay:{total:facts.total,sent:facts.sent,steps:facts.steps,outcome},calls:intent.preparedCalls??[],...(intent.loss?{loss:intent.loss}:{}),
   recovered:true,endedAt:recoveredAt,warning:'Recovered interrupted execution. No command was retried. Inspect actual live state.'};
}

// Fold current journal records by explicit attempt identity. Only executions
// without a terminal record retain their plan, intents and results in memory.
export class ExecutionFold {
  constructor({recoveredAt=Date.now()}={}){Object.assign(this,{recoveredAt,executions:new Map(),receipts:new Map(),lastResolution:null,latest:null,position:0});}
  add(event){
    const {executions,receipts}=this,position=++this.position;
    const id=event.attempt;
    if((event.kind==='accept-intent'||event.kind?.startsWith('replay-'))&&!id)throw Error('Execution record requires an attempt ID');
    if(event.kind==='accept-intent'){executions.set(id,{intent:event,plan:null,intents:new Map(),results:new Map(),position});}
    const execution=executions.get(id);
    if(execution&&!execution.terminal){
      if(event.kind==='replay-plan')execution.plan=event;
      if(event.kind==='replay-intent')execution.intents.set(event.index,event);
      if(event.kind==='replay-result')execution.results.set(event.index,event);
    }
    const resolution=event.lastResolution;
    if(terminals.has(event.kind)){
      // Its own terminal record is authoritative; the step records are no longer needed.
      if(execution)executions.set(id,{terminal:true,position:execution.position});
      if(resolution)receipts.set(id,{position:execution?.position??position,receipt:receiptOf(resolution)});
    }
    if(lifecycle.has(event.kind))this.latest={kind:event.kind,id};
    if(resolution)this.lastResolution=resolution;
  }
  finish(){
    const {executions,receipts,latest,recoveredAt}=this;let dangling=null;
    for(const [id,execution]of executions)if(!execution.terminal){
      const receipt=rebuild(id,execution,recoveredAt);
      receipts.set(id,{position:execution.position,receipt:receiptOf(receipt)});
      if(latest?.kind==='accept-intent'&&latest.id===id)dangling=receipt;
    }
    // A recovered execution ended no later than this recovery.
    return {
     receipts:[...receipts.values()].sort((a,b)=>a.position-b.position).map(r=>r.receipt),
     lastResolution:dangling??this.lastResolution,
     // A preparation whose process ended before accepting or discarding it.
     abandoned:latest?.kind==='prepared'?latest.id:null,
    };
  }
}
export function foldExecution(events,options){const fold=new ExecutionFold(options);for(const event of events)fold.add(event);return fold.finish();}

export function applyRecovery(attempt,facts){
  attempt.receipts=structuredClone(facts.receipts);
  if(facts.lastResolution)attempt.lastResolution=structuredClone(facts.lastResolution);
  return attempt;
}

// Retrieve actual returned data without retaining every protocol payload in RAM
// or putting it into every model request. Intents/prepared results are excluded.
export async function readExecutionEvidence(file,attempt,step) {
  if(!Number.isInteger(step)||step<0)throw Error('Execution step must be a nonnegative integer');
  let found;
  for await(const {bytes,complete}of lines(file)){
    if(!bytes.length)continue;
    const {event,error}=verify(bytes);
    // An unterminated final record is an append still in progress.
    if(error){if(!complete)break;throw Error('Execution journal requires recovery before evidence can be read');}
    if(event.kind==='replay-result'&&event.attempt===attempt&&event.index===step)found=event;
  }
  if(!found||found.refused)throw Error(found?'This step was refused before delivery; nothing was sent':'No recorded live response for this execution step; an intent or missing reply is not evidence');
  return {origin:'live-execution-response',attempt,step,method:found.method,at:found.at,response:await storedField(file,found,'result')??null,executionError:found.error??null,...(found.files?.result?{stored:found.files.result}:{})};
}
