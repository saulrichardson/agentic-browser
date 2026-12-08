import fs from 'node:fs/promises';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {chromium} from 'playwright';
import {WorkingAttempt} from '../attempt.mjs';
import {openExecutionJournal,applyRecovery} from '../journal.mjs';
import {pageState as capturePage} from '../capture.mjs';
import {ReplayBindings,replayTrace,executionTrace} from '../trace.mjs';

// A wedged guest must invalidate the observer instead of retaining pending CDP calls.
// A slow guest (swapping, a heavy page) is not a wedged one: an observation
// waits while the guest keeps answering health checks, up to a cap, and gives
// up once it stops answering (ignoring a deliberate pause for a fork).
export const observationLimits={capMs:120000,intervalMs:5000,silentMs:30000};
async function bounded(browser,operation,machine){
 let timer,watchdog;
 try{return await Promise.race([operation(),new Promise((_,reject)=>{
  const fail=message=>{reject(Error(message));void browser.close();};
  timer=setTimeout(()=>fail('Browser observation timed out'),machine?observationLimits.capMs:15000);
  if(machine){let answered=Date.now(),probing=false;watchdog=setInterval(async()=>{if(probing)return;probing=true;try{await machine.request('/health');answered=Date.now();}catch{if(machine.paused)answered=Date.now();else if(Date.now()-answered>=observationLimits.silentMs)fail('Browser observation stopped: the guest is not answering health checks');}finally{probing=false;}},observationLimits.intervalMs);}
 })]);}finally{clearTimeout(timer);clearInterval(watchdog);}
}
const pageState=(page,machine)=>bounded(page.context().browser(),()=>capturePage(page,{rawScreenshot:true}),machine);
// Observer connections must not change focus/media/download state when attached.
export function observerTransport(url){
 const socket=new WebSocket(url);let closed=false,resolveReady,rejectReady;
 const ready=new Promise((resolve,reject)=>{resolveReady=resolve;rejectReady=reject;});
 const timer=setTimeout(()=>{rejectReady(Error('Observer connection timed out'));transport.close();},10000);
 const finish=()=>{if(closed)return;closed=true;clearTimeout(timer);rejectReady(Error('Observer disconnected'));transport.onclose?.();};
 const transport={ready,send(message){if(closed)throw Error('Observer disconnected');socket.send(JSON.stringify(message));},close(){
  // Invalidate local pending calls now. A paused guest cannot complete the
  // WebSocket close handshake; it must not hold Stop or observer teardown open.
  finish();socket.close();
 }};
 socket.addEventListener('open',()=>{clearTimeout(timer);resolveReady();},{once:true});
 socket.addEventListener('error',()=>{rejectReady(Error('Observer connection failed'));finish();},{once:true});
 socket.addEventListener('close',finish,{once:true});
 socket.addEventListener('message',event=>{if(!closed)transport.onmessage?.(JSON.parse(event.data));});
 return transport;
}
export async function connectBrowser(machine){
 const version=await fetch(machine.endpoint+'/json/version',{signal:AbortSignal.timeout(10000)}).then(r=>r.json());const url=new URL(version.webSocketDebuggerUrl);url.hostname='127.0.0.1';url.port=String(machine.cdpPort);
 const transport=observerTransport(url.href);
 try{await transport.ready;return await chromium.connectOverCDP(transport,{noDefaults:true,timeout:10000});}catch(error){transport.close();throw error;}
}
// Every copy operation that started after the copy first lost information (a
// cancelled request, or an outbound attempt it could not complete) was
// prepared without facts live may supply. Same guest clock as the trace.
export function markLoss(trace,network){
 const firstLossAt=network?.firstLossAt??null;
 for(const entry of trace){if(firstLossAt!==null&&entry.started>firstLossAt)entry.afterLoss=true;else delete entry.afterLoss;}
 return {firstLossAt,blocked:network?.total??0,uncompletable:network?.uncompletable?.total??0};
}
// Restore durable execution facts into a new attempt: receipts outlive the
// process, damaged history refuses execution, and a preparation the previous
// process never ended (it went with that process) is recorded as discarded.
export async function restoreAttempt(attempt,journal){
 applyRecovery(attempt,journal.facts);
 if(journal.damage)attempt.persistenceError=journal.damage;
 else if(journal.facts.abandoned)await journal.record({kind:'discarded',attempt:journal.facts.abandoned,cause:'the process ended before acceptance'}).catch(error=>{attempt.persistenceError=error.message;});
 return attempt;
}
// Close what a pair owns in order: the attempt first (Stop reaches a running
// replay, which still writes its terminal record), then the browser, and only
// then the journal, which refuses any later append.
export async function closeOwned({attempt,browser,journal},{settleMs=10000}={}){
 try{await attempt.close('shutdown');await attempt.settled(settleMs);await browser?.close();}
 finally{await journal.close();}
}
export async function createVMPair({machine,directory,keepSnapshots=false}){
 const health=await machine.request('/health');
 if(health.workingProtocol!==3 || !health.confinedWorker)throw Error('Install the clone-first guest before starting');
 if(!health.viewport)throw Error(health.viewportError??'Guest browser has no verified window viewport; update guest sources from this checkout and restart the guest');
 await fs.mkdir(directory,{recursive:true});
 // Owning the journal comes first: a second process cannot append to it.
 const journal=await openExecutionJournal(path.join(directory,'attempts.jsonl'));
 let browser,page,checkpointInfo;
 try{browser=await connectBrowser(machine);}catch(error){await journal.close();throw error;}
 const preserve=p=>p.on('dialog',()=>{});for(const p of browser.contexts()[0].pages())preserve(p);browser.contexts()[0].on('page',preserve);
 const record=journal.record;
 const ensureBrowser=async()=>{if(!browser.isConnected()){browser=await connectBrowser(machine);for(const p of browser.contexts()[0].pages())preserve(p);browser.contexts()[0].on('page',preserve);}};
 const select=async()=>{await ensureBrowser();return bounded(browser,async()=>{const selected=await machine.request('/api/browser');for(const p of browser.contexts()[0].pages()){const c=await p.context().newCDPSession(p);try{const{targetInfo}=await c.send('Target.getTargetInfo');if(targetInfo.targetId===selected.targetId)return p;}finally{await c.detach();}}throw Error('Live selected page unavailable');},machine);};
 const initialBindings=working=>{
   const bindings=new ReplayBindings();for(const [key,values]of Object.entries(checkpointInfo.identities))for(const v of values)bindings.learn({[key]:v},{[key]:v});
   for(const {documentId,backends}of checkpointInfo.documents){bindings.bind('document',documentId,documentId);for(const id of backends)bindings.scope(documentId).bind('backend',id,id);}
   for(const {scope:[documentId,sessionId],identities}of checkpointInfo.rendererIdentities)for(const [key,values]of Object.entries(identities))for(const id of values)bindings.scope(documentId,sessionId).learn({[key]:id},{[key]:id});
   for(const [kind,values]of checkpointInfo.extensionIdentities)for(const value of values)bindings.bind(kind,value,value);
   for(const key of ['targetId','frameId','loaderId'])bindings.learn({[key]:working.base.identity[key]},{[key]:working.base.identity[key]});
   return bindings;
 };
 const live={
  prepareTrace(trace,working){return executionTrace(trace,initialBindings(working));},
  async checkpoint(){
   page=await select();
   // Fork the worker's displayed observation unchanged. checkpoint-info allocates
   // additional browser identities without replacing the action's view.
   checkpointInfo=await machine.request('/checkpoint-info');return {identity:await identity(page)};
  },
  async review(working){
   const request={fn:'observe',args:{tree_limit:12000}};
   const prepared=await working.machine.request('/execute',request);
   const current=await machine.request('/execute',request);
   if([current,prepared].some(view=>view.error || typeof view.value?.tree!=='string' || !view.images?.some(image=>image.data)))throw Error('Both live and working observations are required for review');
   return {current,prepared};
  },
  async replay(trace,working,{signal,validate,record}){
   const bindings=initialBindings(working);
   return replayTrace(trace,{initialBindings:bindings,signal,validate,record,connect:async connection=>{const {key}=await machine.request('/replay/open',{connection,existing:checkpointInfo.connections.includes(connection)});return {document:async sessionId=>(await machine.request('/replay/document',{key,sessionId})).documentId,send:(method,params,sessionId)=>machine.request('/replay/send',{key,method,params,sessionId}),close:()=>machine.request('/replay/close',{key})};}});
  }
 };
 async function identity(p){return bounded(browser,async()=>{const c=await p.context().newCDPSession(p);try{const {targetInfo}=await c.send('Target.getTargetInfo'),{frameTree}=await c.send('Page.getFrameTree');return {targetId:targetInfo.targetId,frameId:frameTree.frame.id,loaderId:frameTree.frame.loaderId};}finally{await c.detach();}},machine);}
 const attempt=new WorkingAttempt({live,record,createWorking:async base=>{
  const forkDirectory=path.join(directory,'fork-'+randomUUID());const started=performance.now();
  const discard=async()=>{if(!keepSnapshots)for(const name of ['disk.raw','memory.vzstate','efi','machine-id','control-token'])await fs.rm(path.join(forkDirectory,name),{force:true});};
  // Detach the observer before copying its sockets; guest application stays alive.
  await browser.close();let clone;
  try{
   try{clone=await machine.fork(forkDirectory);}
   finally{await ensureBrowser();page=await select();}
  }catch(error){await clone?.close();await discard();throw error;}
  try{
   await clone.request('/working-network',{});
   const selected=await clone.request('/api/browser');
   if(selected.targetId!==base.identity.targetId)throw Error('Snapshot lost selected page');
   await clone.request('/trace',undefined,'DELETE');
   await record({kind:'vm-fork',milliseconds:performance.now()-started,directory:forkDirectory,memoryBytes:(await fs.stat(path.join(forkDirectory,'memory.vzstate'))).size,...(clone.forkTimings?{timings:clone.forkTimings}:{})});
   const working={base,trace:[],machine:clone,blocked:[],async refreshTrace(){this.trace=await clone.request('/trace');this.network=await clone.request('/working-network');this.blocked=this.network.requests;this.loss=markLoss(this.trace,this.network);},async execute(request){try{return await clone.request('/execute',request);}finally{await this.refreshTrace();}},async close(){await clone.close();await discard();}};return working;
  }catch(e){await clone.close();await discard();throw e;}
 }});
 await restoreAttempt(attempt,journal);
 return {attempt,machine,async executionEvidence(id,step){if(!attempt.receipts.some(r=>r.attempt===id))throw Error('Unknown execution receipt');return journal.evidence(id,step);},async interrupt(cause='Stop'){machine.cancelRequests();const closing=browser.close();await attempt.close(cause);await closing;},async observeLive(){page=await select();return pageState(page,machine);},async close(){await closeOwned({attempt,browser,journal});}};
}
