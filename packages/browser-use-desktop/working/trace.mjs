import {setTimeout as sleep} from 'node:timers/promises';
// CDP by-value payloads are application data, not protocol identities.
// RemoteObject.value and CallArgument.value retain arbitrary keys unchanged.
const remoteTypes=new Set(['object','function','undefined','string','number','boolean','symbol','bigint']);
const literalValue=(parent,key,field)=>field==='value'&&(key==='arguments'||remoteTypes.has(parent.type));
export const protocolEntries=(value,key='')=>Object.entries(value).filter(([field])=>!literalValue(value,key,field));
// CDP identifiers are local to a browser/session. Never copy them verbatim.
const kinds = new Map(Object.entries({documentId:'document',browserContextId:'browserContext',sessionId:'session',targetId:'target',openerId:'target',frameId:'frame',parentFrameId:'frame',loaderId:'loader',backendNodeId:'backend',backendDOMNodeId:'backend',nodeId:'node',objectId:'object',executionContextId:'context',contextId:'context',uniqueContextId:'uniqueContext'}));
// Renderer identifiers are not browser-global: navigation and other renderer
// processes can reuse the same integer. Backend nodes belong to a document;
// frontend handles additionally belong to the protocol session that made them.
const documentKinds=new Set(['backend','context','uniqueContext']);
const sessionKinds=new Set(['node','object']);
class ScopedMaps {
  constructor(root,documentId,sessionId){this.root=root;this.documentId=documentId;this.sessionId=sessionId;}
  key(kind){return documentKinds.has(kind)?JSON.stringify([kind,this.documentId]):sessionKinds.has(kind)?JSON.stringify([kind,this.documentId,this.sessionId]):kind;}
  get(kind){return this.root.get(this.key(kind));}
  set(kind,value){this.root.set(this.key(kind),value);return this;}
}
export class ReplayBindings {
  constructor(maps=new Map()) { this.maps=maps; this.required=null; this.extensionRequired=null; }
  scope(documentId,sessionId){return documentId===undefined?this:new ReplayBindings(new ScopedMaps(this.maps instanceof ScopedMaps?this.maps.root:this.maps,documentId,sessionId));}
  needs(value,key='') {
    if(!this.required)return true;
    const kind=kinds.get(key);
    if(kind&&value!==null&&typeof value!=='object')return this.required.get(kind)?.has(value)??false;
    if(Array.isArray(value))return value.some(v=>this.needs(v,key));
    if(value&&typeof value==='object')return protocolEntries(value,key).some(([k,v])=>this.needs(v,k==='id'&&key==='frame'?'frameId':k));
    return false;
  }
  bind(kind, from, to) {
    if(from===undefined||from===null)return;
    if(to===undefined||to===null)throw Error('Missing replay identity: '+kind);
    const map=this.maps.get(kind)||new Map(); this.maps.set(kind,map);
    if(map.has(from)&&map.get(from)!==to)throw Error('Conflicting replay identity: '+kind);
    map.set(from,to);
  }
  rememberExtension(namespace,value){
    // Only for identities observed in the same running browser. A memory fork
    // preserves these; separately created browsers still need result matching.
    if(Array.isArray(value)){for(const item of value)this.rememberExtension(namespace,item);return;}
    if(!value||typeof value!=='object')return;
    if(value.id!==undefined)this.bind('extension:'+namespace,value.id,value.id);
    for(const [key,item]of Object.entries(value)){
      const ns=extensionFields[key];
      if(ns)for(const id of Array.isArray(item)?item:[item])if(id!==-1&&id!==-2)this.bind('extension:'+ns,id,id);
      if(item&&typeof item==='object')this.rememberExtension(key==='tabs'?'tabs':namespace,item);
    }
  }
  extensionParams(job){
    const namespace=job.namespace;
    const id=(ns,value)=>{if(value===-1||value===-2)return value;const mapped=this.maps.get('extension:'+ns)?.get(value);if(mapped===undefined)throw Error('Unmapped browser API identity: '+ns);return mapped;};
    const walk=(value,key='')=>{
      const fields={tabId:'tabs',tabIds:'tabs',windowId:'windows',openerTabId:'tabs',groupId:'tabGroups',parentId:'bookmarks'};
      if(fields[key])return Array.isArray(value)?value.map(v=>id(fields[key],v)):id(fields[key],value);
      if(Array.isArray(value))return value.map(v=>walk(v));
      if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value).map(([k,v])=>[k,walk(v,k)]));return value;
    };
    const args=walk(job.args??[]),first=args[0];
    if(namespace!=='clipboard'&&(typeof first==='number'||namespace==='bookmarks'&&typeof first==='string'&&!['search'].includes(job.method)))args[0]=id(job.method==='captureVisibleTab'?'windows':namespace,first);
    if(Array.isArray(first)&&['tabs','bookmarks'].includes(namespace))args[0]=first.map(v=>id(namespace,v));
    return {...job,args};
  }
  learnExtension(namespace,before,after){
    if(before===null||before===undefined)return;
    if(this.extensionRequired&&!extensionNeeds(namespace,before,this.extensionRequired))return;
    if(Array.isArray(before)){
      if(!Array.isArray(after))throw Error('Browser API result changed');
      for(let i=0;i<before.length;i++){
        const item=before[i];if(this.extensionRequired&&!extensionNeeds(namespace,item,this.extensionRequired))continue;let target=after[i];
        if(item&&typeof item==='object'&&item.id!==undefined){const mapped=this.maps.get('extension:'+namespace)?.get(item.id);const matches=after.filter(v=>mapped!==undefined&&v.id===mapped);if(matches.length!==1)throw Error('Ambiguous browser API identity');target=matches[0];}
        this.learnExtension(namespace,item,target);
      }return;
    }
    if(typeof before==='object'){
      if(before.id!==undefined)this.bind('extension:'+namespace,before.id,after?.id);
      for(const [key,value]of Object.entries(before)){
        const ns={windowId:'windows',openerTabId:'tabs',groupId:'tabGroups',parentId:'bookmarks'}[key];
        if(ns&&value!==-1&&value!==-2)this.bind('extension:'+ns,value,after?.[key]);
        if(value&&typeof value==='object')this.learnExtension(key==='tabs'?'tabs':namespace,value,after?.[key]);
      }
    }
  }
  translate(value,key='') {
    if(value===null||value===undefined)return value;
    const kind=kinds.get(key);
    if(kind&&typeof value!=='object'){
      const mapped=this.maps.get(kind)?.get(value);
      if(mapped===undefined)throw Error('Unmapped replay identity: '+key);
      return mapped;
    }
    if(Array.isArray(value))return value.map(v=>this.translate(v,key));
    if(typeof value==='object'){const scope=value.documentId===undefined?this:this.scope(value.documentId);return Object.fromEntries(Object.entries(value).map(([k,v])=>[k,literalValue(value,key,k)?v:scope.translate(v,k)]));}
    return value;
  }
  learn(before,after,key='') {
    if(before===null||before===undefined||!this.needs(before,key))return;
    if(kinds.has(key)&&typeof before!=='object'){this.bind(kinds.get(key),before,after);return;}
    if(key==='targetInfos'&&Array.isArray(before)){
      for(const target of before){
        const known=this.maps.get('target')?.get(target.targetId);
        const candidates=(after??[]).filter(t=>known!==undefined&&t.targetId===known);
        if(candidates.length===1)this.learn(target,candidates[0]);
        // Unmatched discovered targets get no binding. Any attempted use refuses.
      }return;
    }
    if(Array.isArray(before)){
      if(!Array.isArray(after))throw Error('Replay identity result missing: '+key);
      for(const value of before){
        if(!this.needs(value,key))continue;
        // Protocol property descriptors have stable string keys, even when
        // the returned handles are new. Other arrays need observed identities.
        const expected=new Map();collectIdentities(value,expected,key);
        const namedProperty=['result','internalProperties','privateProperties'].includes(key)&&typeof value?.name==='string';
        const candidates=namedProperty?after.filter(candidate=>candidate?.name===value.name):value?.backendDOMNodeId!==undefined?after.filter(candidate=>{
          const known=this.maps.get('backend')?.get(value.backendDOMNodeId);
          if(known!==undefined)return candidate.backendDOMNodeId===known;
          return false;
        }):after.filter(candidate=>{
          const actual=new Map();collectIdentities(candidate,actual,key);
          return [...expected].some(([kind,ids])=>[...ids].some(id=>actual.get(kind)?.has(this.maps.get(kind)?.get(id))));
        });
        if(candidates.length!==1)throw Error('Replay identity is missing or ambiguous: '+key+' (role '+(value?.role?.value??'unknown')+', candidates '+candidates.length+')');
        this.learn(value,candidates[0],key);
      }return;
    }
    if(typeof before==='object'){
      // Frame-tree IDs are named `id`, unlike ordinary frameId parameters.
      if(key==='frame'&&before.id!==undefined&&this.needs(before.id,'frameId'))this.bind('frame',before.id,after?.id);
      // AX/DOM arrays must not silently bind a different element by its position.
      for(const [k,v]of protocolEntries(before,key))this.learn(v,after?.[k],k);
    }
  }
}


const extensionFields={tabId:'tabs',tabIds:'tabs',windowId:'windows',openerTabId:'tabs',groupId:'tabGroups',parentId:'bookmarks'};
function extensionNeeds(namespace,value,required){
 if(Array.isArray(value))return value.some(v=>extensionNeeds(namespace,v,required));
 if(!value||typeof value!=='object')return false;
 if(value.id!==undefined&&required.get(namespace)?.has(value.id))return true;
 return Object.entries(value).some(([k,v])=>extensionFields[k]&&required.get(extensionFields[k])?.has(v)||v&&typeof v==='object'&&extensionNeeds(k==='tabs'?'tabs':namespace,v,required));
}
function extensionIdentities(trace){
 const required=new Map(),add=(ns,id)=>{if(id===-1||id===-2)return;const set=required.get(ns)??new Set();set.add(id);required.set(ns,set);};
 const walk=value=>{if(Array.isArray(value)){value.forEach(walk);return;}if(value&&typeof value==='object')for(const[k,v]of Object.entries(value)){if(extensionFields[k])for(const id of Array.isArray(v)?v:[v])add(extensionFields[k],id);else walk(v);}};
 for(const e of trace)if(e.method==='BrowserUse.extension'){
  const {namespace,method,args=[]}=e.params;walk(args);const first=args[0];
  if(namespace!=='clipboard'&&(typeof first==='number'||namespace==='bookmarks'&&typeof first==='string'&&method!=='search'))add(method==='captureVisibleTab'?'windows':namespace,first);
  if(Array.isArray(first)&&['tabs','bookmarks'].includes(namespace))first.forEach(id=>add(namespace,id));
 }
 return required;
}

// Automatic view capture is evidence, not a model-issued browser operation.
// Retain its identity providers and protocol event setup where needed, rather
// than replaying incidental reads of every node on a changing page. Explicit
// model inspection/code has observation:false and is ALWAYS retained.
const observationSetup=new Set(['Page.enable','Runtime.enable','Network.enable','DOM.enable']);
function collectIdentities(value, into, key='') {
  if(value===null||value===undefined)return;
  const kind=kinds.get(key);
  if(kind&&typeof value!=='object'){const set=into.get(kind)??new Set();set.add(value);into.set(kind,set);return;}
  if(Array.isArray(value)){for(const v of value)collectIdentities(v,into,key);}
  else if(typeof value==='object')for(const [k,v]of protocolEntries(value,key))collectIdentities(v,into,k==='id'&&key==='frame'?'frameId':k);
}
function identityUses(entry,visit){
 const collect=(value,key,documentId,sessionId)=>{
  if(value===null||value===undefined)return;
  const kind=kinds.get(key);
  if(kind&&typeof value!=='object'){visit(kind,value,documentId,sessionId);return;}
  if(Array.isArray(value)){for(const v of value)collect(v,key,documentId,sessionId);}
  else if(typeof value==='object')for(const [k,v]of protocolEntries(value,key))collect(v,k==='id'&&key==='frame'?'frameId':k,value.documentId??documentId,sessionId);
 };
 collect(entry.params,'',entry.documentId,entry.sessionId);collect(entry.sessionId,'sessionId');
}
export function requiredIdentities(trace,scope){
 const ids=new Map();for(const entry of trace)identityUses(entry,(kind,id,documentId,sessionId)=>{
  if(scope&&(documentKinds.has(kind)||sessionKinds.has(kind))&&(documentId!==scope.documentId||sessionKinds.has(kind)&&sessionId!==scope.sessionId))return;
  const set=ids.get(kind)??new Set();set.add(id);ids.set(kind,set);
 });return ids;
}
export function executionTrace(trace,initialBindings=new ReplayBindings()){
 const needed=new ReplayBindings(),kept=[];
 for(const entry of [...trace].reverse()){
  const resultNeeds=new ReplayBindings();resultNeeds.required=needed.scope(entry.documentId,entry.sessionId).maps;
  if(entry.observation&&!observationSetup.has(entry.method)&&!resultNeeds.needs(entry.result))continue;
  kept.push(entry);
  identityUses(entry,(kind,id,documentId,sessionId)=>{
   // Copied identities need no incidental observer handles to rediscover them.
   // Keep each requirement in its document/session so equal numbers elsewhere
   // cannot remove or satisfy a dependency.
   if(initialBindings.scope(documentId,sessionId).maps.get(kind)?.has(id))return;
   const into=needed.scope(documentId,sessionId).maps,set=into.get(kind)??new Set();set.add(id);into.set(kind,set);
  });
 }
 return kept.reverse();
}

// What an execution receipt can prove, step by step, from the same facts the
// journal keeps: an intent precedes every send, a result follows every reply.
// A reply carrying an error was still delivered. A refusal or an unsent step
// reached nothing. Live receipts and recovered receipts use this one rule.
const delivery=step=>step.state==='sent'?(step.error?'acknowledged-error':'acknowledged'):step.state==='unknown'||step.state==='sending'?'no-reply':step.state==='refused'?'refused':'never-issued';
export function receiptFacts(steps,total=steps.length){
  steps=steps.map(step=>({...step,delivery:delivery(step)}));
  const uncertainSteps=steps.filter(s=>s.delivery==='no-reply').map(s=>s.index);
  const neverIssuedSteps=steps.filter(s=>s.delivery==='never-issued'||s.delivery==='refused').map(s=>s.index);
  const acknowledged=steps.filter(s=>s.delivery.startsWith('acknowledged')).length,issued=acknowledged+uncertainSteps.length;
  // Every step acknowledged is all_sent, even if a stop arrived during the
  // final bookkeeping; stopped means some step was never issued. With an
  // unknown plan, an issued prefix cannot be shown to be complete.
  const outcome=uncertainSteps.length?'uncertain':total===null?(issued?'uncertain':'nothing_sent'):issued===total?'all_sent':issued?'stopped':'nothing_sent';
  return {total,sent:acknowledged,issued,acknowledged,uncertainSteps,neverIssuedSteps,steps,outcome};
}
// Receipts and lifecycle records keep delivery facts. Live reply payloads stay
// in their own replay-result records, stored once.
export const withoutReplies=value=>value?.steps?{...value,steps:value.steps.map(({result,...step})=>step)}:value;
// A model's timed wait is a reviewed operation recorded in the copy: replay
// waits as long, instead of treating it as incidental pacing.
export const WAIT='BrowserUse.wait';
// The retained receipt of one execution decision. Working-copy output is not an
// execution fact; a decision that sent nothing stays one small refusal.
export function receiptOf(resolution){
  const {lastWorkingOutcome,...facts}=resolution;
  // One interrupted before its first send and recovered is not a refusal.

  return structuredClone({...facts,...(facts.result?{result:withoutReplies(facts.result)}:{}),...(facts.replay?{replay:withoutReplies(facts.replay)}:{})});
}

export async function replayTrace(trace, {connect, initialBindings, signal, record, validate=()=>{}, timeoutMs=60000, cleanupMs=100}) {
  const unsettled=trace.some(entry=>entry.finished == null);

  // Each step keeps the prepared call it belongs to and whether the copy had
  // already lost information when it was prepared.
  const steps=trace.map((entry,index)=>({index,method:entry.method,...(Number.isInteger(entry.call)?{call:entry.call}:{}),...(entry.afterLoss?{afterLoss:true}:{}),state:'unsent'}));
  const receipt=()=>receiptFacts(structuredClone(steps));
  // Refusals known before anything is sent carry an explicit nothing-sent receipt.
  const refuse=message=>Object.assign(Error(message),{replay:{...receipt(),outcome:'nothing_sent',refused:message}});
  if(unsettled)throw refuse('Cannot accept an attempt containing an unsettled protocol command');
  if(signal?.aborted)throw refuse(signal.reason?.message??'Execution cancelled');
  // Only explicit waits are actions. Host scheduling, capture and model latency
  // are not browser instructions and must not become replay delays.
  const waits=trace.reduce((total,entry)=>total+(entry.method===WAIT?Math.max(0,Number(entry.params?.milliseconds)||0):0),0);
  if(waits>=timeoutMs)throw refuse(`Reviewed waits total ${waits} ms, at or beyond the ${timeoutMs} ms segment deadline; nothing was sent`);
  const bindings=initialBindings, connections=new Map(), pending=[], halt=new AbortController();
  let failure, active=true, timer, rejectStop;
  const stopped=new Promise((_,reject)=>{rejectStop=reject;});
  // Observe rejection even before the first adapter call enters the race.
  stopped.catch(()=>{});
  // Stopping also cancels any local sleep (pacing or a reviewed wait).
  const stop=error=>{failure??=error instanceof Error?error:Error(String(error));rejectStop(failure);halt.abort(failure);};
  const gate=()=>{signal?.throwIfAborted();validate();if(!active||failure)throw failure??Error('Execution closed');};
  const wait=operation=>Promise.race([Promise.resolve(operation),stopped]);
  const abort=()=>stop(signal.reason??Error('Execution cancelled'));
  signal?.addEventListener('abort',abort,{once:true});
  timer=setTimeout(()=>stop(Error('Live segment execution deadline exceeded')),timeoutMs);
  // Authorization can be withdrawn while a reply is outstanding (steering,
  // ownership change). Notice it within a bounded time, not only at the next send.
  const poll=setInterval(()=>{try{validate();}catch(error){stop(error);}},100);
  try {
    // The plan is durable before the first intent, so an interrupted execution
    // always reads back as "k of n issued", including what was never issued.
    await wait(record({kind:'replay-plan',total:steps.length,steps:steps.map(({state,...step})=>step)}));
    for(let i=0;i<trace.length;i++){
      gate();
      const entry=trace[i];
      // A reply only supplies identities to later commands. Rebinding identities
      // consumed before this reply makes harmless post-action page changes look
      // like target changes. Share learned mappings, but scope result validation
      // to this reply's consumers (including overlapping later calls).
      const commandBindings=bindings.scope(entry.documentId,entry.sessionId);
      const resultBindings=new ReplayBindings(commandBindings.maps);
      resultBindings.required=requiredIdentities(trace.slice(i+1),entry);
      resultBindings.extensionRequired=extensionIdentities(trace.slice(i+1));
      // Retain overlap (notably modal dialogs), but do not pass a dependency
      // whose original reply was already available before this call began.
      // A call that ended without a browser reply (local timeout, disconnect)
      // gave later calls nothing to wait for in the copy; do not wait live.
      await wait(Promise.all(pending.filter(p=>p.replied&&p.finished<=entry.started).map(p=>p.promise)));
      if(entry.method===WAIT){
        // Nothing reaches the browser: an interrupted wait leaves the step
        // never issued, not uncertain. Stop cancels it at once.
        gate();await wait(sleep(entry.params.milliseconds,undefined,{signal:halt.signal}));gate();
        steps[i].state='sent';steps[i].result={waitedMilliseconds:entry.params.milliseconds};
        await wait(record({kind:'replay-result',index:i,method:WAIT,result:steps[i].result}));
        continue;
      }
      let connection=connections.get(entry.connection);
      if(!connection){connection=await wait(Promise.resolve(connect(entry.connection)).then(c=>{if(!active){Promise.resolve().then(()=>c.close()).catch(()=>{});throw failure??Error("Execution closed");}return c;}));connections.set(entry.connection,connection);}
      const params=entry.method==='BrowserUse.extension'?bindings.extensionParams(entry.params):commandBindings.translate(entry.params), sessionId=entry.sessionId?bindings.translate(entry.sessionId,'sessionId'):undefined;
      const addressed = requiredIdentities([entry]);
      if(entry.documentId!==undefined && [...addressed.keys()].some(kind=>documentKinds.has(kind)||sessionKinds.has(kind))){
        const actual=await wait(connection.document(sessionId));
        bindings.bind('document',entry.documentId,actual);
      }
      await wait(record({kind:'replay-intent',index:i,method:entry.method}));
      const promise=(async()=>{
        gate();
        let result;
        steps[i].state='sending';
        try{
          result=await wait(connection.send(entry.method,params,sessionId));
          if(!active)throw failure??Error("Execution closed");
        }catch(error){
          if(!(error instanceof Error))error=Error(String(error));
          if(!active)throw error;
          if(steps[i].state==='sending')steps[i].state='unknown';
          steps[i].error=error.message;throw error;
        }
        // The guest refused before dispatch: nothing reached the browser. The
        // refusal is a durable fact too, so recovery cannot read it as no reply.
        if(result?.replayRefused){
          steps[i].state='refused';steps[i].error=result.replayRefused;
          const refusal=Error(result.replayRefused);stop(refusal);
          await wait(record({kind:'replay-result',index:i,method:entry.method,refused:result.replayRefused}));
          throw refusal;
        }
        steps[i].state='sent';steps[i].result=result;
        // A protocol response is not necessarily successful execution. An error
        // reply keeps its body: what failed is evidence too.
        const error=result?.replayProtocolError??(result?.exceptionDetails?'Browser execution exception':undefined);
        if(error){
          steps[i].error=error;
          const failed=Error(error);stop(failed);
          await wait(record({kind:'replay-result',index:i,method:entry.method,error,result}));
          throw failed;
        }
        // Replay issues the reviewed operations, not the copy's responses.
        // A call that failed offline may succeed live. Only identity consumers
        // constrain results; task success needs live evidence.
        await wait(record({kind:'replay-result',index:i,method:entry.method,result}));
        if(entry.method==='BrowserUse.extension'){
          if(entry.selectedTargetId!==undefined){
            resultBindings.learn({targetId:entry.selectedTargetId},{targetId:result.selectedTargetId});
            result=result.value;
          }
          resultBindings.learnExtension(entry.params.namespace,entry.result,result);
        }else resultBindings.learn(entry.result,result);
      })();
      promise.catch(stop);pending.push({finished:entry.finished,replied:entry.replied!==false,promise});
    }
    await wait(Promise.all(pending.map(p=>p.promise)));
    return {replayed:trace.length,...receipt(),outcome:'all_sent'};
  } catch(error){
    if(!(error instanceof Error))error=Error(String(error));
    // A cancelled local sleep reports the stop that cancelled it.
    if(failure&&error.name==='AbortError')error=failure;
    stop(error);active=false;
    for(const step of steps)if(step.state==='sending')step.state='unknown';
    const detail=receipt();error.replay=detail;
    if(!detail.issued)detail.refused=error.message;
    // Every step was acknowledged: the stop came during final bookkeeping.
    if(detail.outcome==='all_sent'&&!detail.steps.some(s=>s.error))detail.stoppedDuringBookkeeping=true;
    // The adapter's durable writer may itself be unavailable. Preserve the
    // receipt on the error; never let logging prevent local stopping. A slow
    // record is not a failed one: only a failure seen within the bound is
    // labelled here. A later failure (or the journal deadline) poisons the
    // writer and surfaces through the attempt's terminal record instead.
    let settled=false,logTimer;
    const logged=Promise.resolve().then(()=>record({kind:'replay-stopped',...withoutReplies(error.replay),error:error.message})).catch(e=>{if(!settled)error.replay.persistenceError=e?.message??String(e);});
    try{await Promise.race([logged,new Promise(resolve=>{logTimer=setTimeout(resolve,cleanupMs);})]);}finally{settled=true;clearTimeout(logTimer);}
    throw error;
  } finally {
    active=false;halt.abort();clearTimeout(timer);clearInterval(poll);signal?.removeEventListener('abort',abort);
    let closeTimer;try{await Promise.race([Promise.allSettled([...connections.values()].map(c=>Promise.resolve().then(()=>c.close()))),new Promise(resolve=>{closeTimer=setTimeout(resolve,cleanupMs);})]);}finally{clearTimeout(closeTimer);}
  }
}

// Recorded wall-clock overlap does not establish that a live modal has opened.
// Preserve the browser event dependency before answering a dialog.
export function dialogTransport(events, send) {
  const open=new Set(),waiters=new Map();
  const event=e=>{
    if(e.method==='Page.javascriptDialogOpening'){open.add(e.sessionId);waiters.get(e.sessionId)?.resolve();}
    if(e.method==='Page.javascriptDialogClosed')open.delete(e.sessionId);
  };
  events.on('event',event);
  return {
    async send(method,params,sid){
      if(method==='Page.handleJavaScriptDialog'&&!open.has(sid))await new Promise((resolve,reject)=>{
        const timer=setTimeout(()=>{waiters.delete(sid);reject(Error('Replay dialog did not open'));},10000);
        waiters.set(sid,{resolve:()=>{clearTimeout(timer);waiters.delete(sid);resolve();},reject:()=>{clearTimeout(timer);waiters.delete(sid);reject(Error('Replay closed before dialog opened'));}});
      });
      return send(method,params,sid);
    },
    close(){events.off('event',event);for(const waiter of [...waiters.values()])waiter.reject();}
  };
}
