import {randomUUID} from 'node:crypto';
import {receiptFacts,receiptOf,withoutReplies} from './trace.mjs';
const liveReplayOf={uncertain:'uncertain',all_sent:'completed',stopped:'partial',nothing_sent:'not_started'};
// A receipt keeps a bounded preview of its last live replies; every full reply
// stays in its replay-result record, retrievable by attempt and step.
const REPLY_PREVIEW=300,PREVIEWED_STEPS=40;
const withReplyPreviews=value=>{
  if(!value?.steps)return value;
  const previewed=new Set(value.steps.filter(step=>step.result!==undefined).slice(-PREVIEWED_STEPS));
  return {...value,steps:value.steps.map(step=>{
    if(!previewed.has(step))return step;const text=JSON.stringify(step.result)??'null';
    return {...step,reply:text.length>REPLY_PREVIEW?text.slice(0,REPLY_PREVIEW)+`… [${text.length} characters]`:text};
  })};
};

// Application-independent lifecycle. Adapters own browser mechanics, never policy.
export class WorkingAttempt {
  constructor({live, createWorking, record = async () => {}, recordTimeoutMs=5000, cleanupTimeoutMs=1000, cleanupWaitMs=30000}) {
    Object.assign(this, {live, createWorking, cleanupTimeoutMs, cleanupWaitMs}); this.cleanupWaiters=new Set();
    this.record=async event=>{
      if(this.persistenceError)throw Error(this.persistenceError);
      let timer;try{return await Promise.race([Promise.resolve().then(()=>record(event)),new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('Execution journal deadline exceeded')),recordTimeoutMs);})]);}
      catch(error){if(!(error instanceof Error))error=Error(String(error));this.persistenceError=error.message;throw error;}finally{clearTimeout(timer);}
    }; this.state = 'empty'; this.revision = 0; this.calls=[]; this.busy = false; this.generation=0; this.receipts=[];
  }
  async disposeWorking() {
    const working=this.working;this.working=null;if(!working)return;
    const cleanup=Promise.resolve().then(()=>working.close());this.cleanupPending=cleanup;
    cleanup.then(()=>{if(this.cleanupPending===cleanup)this.cleanupPending=null;},error=>{this.cleanupError=String(error?.message??error);if(this.cleanupPending===cleanup)this.cleanupPending=null;});
    let timer;try{await Promise.race([cleanup,new Promise(resolve=>{timer=setTimeout(resolve,this.cleanupTimeoutMs);})]);}catch(error){this.cleanupError=String(error?.message??error);}finally{clearTimeout(timer);}
  }
  // A closed copy's teardown (stopping its VM, deleting its disk) can outlast
  // the close bound under heavy host I/O. New work waits for it, bounded,
  // instead of refusing while it is merely slow; it still refuses when cleanup
  // failed or never finished. Stop ends the wait: the result says whether it did.
  async cleanupSettled() {
    const pending=this.cleanupPending,generation=this.generation;if(!pending||this.cleanupError)return false;
    let timer,wake;
    try{await Promise.race([pending.then(()=>{},()=>{}),new Promise(resolve=>{timer=setTimeout(resolve,this.cleanupWaitMs);}),new Promise(resolve=>{wake=resolve;this.cleanupWaiters.add(resolve);})]);}
    finally{clearTimeout(timer);this.cleanupWaiters.delete(wake);}
    return generation!==this.generation;
  }
  // One receipt per execution decision, keyed by its attempt id.
  retainReceipt() {
    const receipt=receiptOf(this.lastResolution);
    this.receipts=this.receipts.filter(r=>r.attempt!==receipt.attempt);
    this.receipts.push(receipt);
  }
  async exclusive(fn) {
    if (this.busy) throw Error('Working browser is busy');
    this.busy = true;
    const running=(async()=>{try { return await fn(); } finally { this.busy = false; }})();
    this.running=running;return running;
  }
  // Wait, bounded, for the operation holding the lifecycle lock to finish: an
  // acceptance stopped by close() still writes its terminal record.
  async settled(timeoutMs) {
    if(!this.busy||!this.running)return;
    let timer;try{await Promise.race([this.running.then(()=>{},()=>{}),new Promise(resolve=>{timer=setTimeout(resolve,timeoutMs);})]);}finally{clearTimeout(timer);}
  }
  status() {
    const network=this.working?.network;
    const review=this.reviewed;
    return {
      ...this.eventStatus(),
      persistenceError:this.persistenceError??null,
      cleanupPending:!!this.cleanupPending,
      cleanupError:this.cleanupError??null,
      reviewedOperations:review?.trace.map(({connection,method,params,sessionId})=>({
        connection,method,params:structuredClone(params),sessionId
      })),
      preparedCalls:structuredClone(review?.calls ?? (this.working ? this.calls : [])),
      blockedRequests:this.working?.blocked??[],
      ...(network?{requestPreview:{total:network.total,omitted:network.omitted,errors:network.errors}}:{}),
      receipts:structuredClone(this.receipts),
      lastResolution:structuredClone(this.lastResolution??null)
    };
  }
  // What every lifecycle record carries: identity and state, bounded. Never
  // the receipts list, the copy's outputs or live payloads. Records that
  // change the last decision add it explicitly.
  eventStatus() {
    return {attempt:this.id,revision:this.revision,state:this.state,view:this.reviewed?'review':this.working?'working':'live',review:this.reviewed?{token:this.reviewed.token,revision:this.reviewed.revision,capturedAt:this.reviewed.capturedAt}:null,operations:this.working?.trace?.length??0,...(this.persistenceError?{persistenceError:this.persistenceError}:{}),...(this.cleanupPending?{cleanupPending:true}:{}),...(this.cleanupError?{cleanupError:this.cleanupError}:{})};
  }
  decisionStatus() { return {...this.eventStatus(),lastResolution:structuredClone(this.lastResolution??null)}; }
  // Preparation forks the live browser; it takes the same lock as review,
  // accept and reset, so it cannot start while a replay is still unwinding.
  async prepare() { return this.exclusive(()=>this.prepareLocked()); }
  async prepareLocked() {
    if(this.persistenceError)throw Error('Execution journal unavailable: '+this.persistenceError);
    if(await this.cleanupSettled())throw Error('Preparation cancelled');
    if(this.cleanupPending||this.cleanupError)throw Error('Prior working browser cleanup is not established');


    if (this.working) return;
    const generation=this.generation,id=randomUUID();
    // Until the copy exists, Stop can still name and discard this preparation.
    this.preparing={id};
    try{
      this.base = await this.live.checkpoint();
      if(generation!==this.generation)throw Error('Preparation cancelled');
      this.id = id; this.calls=[]; this.traceCalls=[]; this.revision++;
      const working=await this.createWorking(this.base);
      if(generation!==this.generation){await working.close();throw Error('Preparation cancelled');}
      this.working=working;
      this.state = 'prepared';
    }finally{if(this.preparing?.id===id)this.preparing=null;}
    await this.record({kind:'prepared',...this.eventStatus(),base:this.base.identity});
  }
  async execute(request) {
    return this.exclusive(async()=>{
      await this.prepareLocked();
      // A failed call may have changed the working page. Its revision still advances.
      this.revision++; this.reviewed=null;
      const isCall=!!(request.code||request.fn==='interact'||request.fn==='inspect'||request.method);
      if(isCall)this.calls.push(structuredClone(request.code?{code:request.code}:request.fn==='interact'?request.args.interaction:request));
      const call=isCall?this.calls.at(-1):null,count=this.calls.length;
      try { const result=await this.working.execute(request);
        if(call&&count===this.calls.length){
          const outcome=[result.error,result.value?.detail||result.value?.lines?.join('\n')||result.output||JSON.stringify(result.value??null)].filter(Boolean).join('\n');
          call.outcome=outcome.length>4000?outcome.slice(0,4000)+`\n[Tool result truncated: showing 4000 of ${outcome.length} characters. Retrieve the full recorded result from history if needed.]`:outcome;
        }
        return result; }
      finally { this.annotate(call?count-1:-1);await this.record({kind:'working-call',request,...this.eventStatus(),...(call?.outcome!==undefined?{outcome:call.outcome}:{})}); }
    });
  }
  // Each copy trace entry belongs to the prepared call during which it was
  // first seen (harness observation belongs to none). A call is marked
  // afterLoss when any of its entries started after the copy lost information.
  annotate(callIndex) {
    const trace=this.working?.trace??[];
    for(const [i,entry]of trace.entries()){this.traceCalls[i]??=callIndex;if(this.traceCalls[i]>=0)entry.call=this.traceCalls[i];else delete entry.call;}
    for(const [i,call]of this.calls.entries()){if(trace.some(entry=>entry.call===i&&entry.afterLoss))call.afterLoss=true;else delete call.afterLoss;}
  }
  async review(revision) {
    return this.exclusive(async()=>{
      if(!this.working || this.state!=='prepared' || revision!==this.revision)throw Error('Review requires the current prepared revision');
      this.reviewed=null;
      const result=await this.live.review(this.working);
      // The worker can finish background protocol replies after execute returns.
      // Freeze the current recorded results for this review, not an older copy
      // that still labels those same commands as unsettled.
      await this.working?.refreshTrace?.();
      // Entries first seen now are the review's own observation: no call made them.
      this.annotate(-1);
      if(!this.working||revision!==this.revision)throw Error('Review invalidated while capturing');
      const trace = structuredClone(this.live.prepareTrace?.(this.working.trace,this.working) ?? this.working.trace);
      if (trace.some(entry => entry.finished == null)) throw Error('Working command is still pending');
      this.reviewed={trace, calls:structuredClone(this.calls), token:randomUUID(),revision,capturedAt:new Date().toISOString()};
      await this.record({kind:'review',...this.eventStatus()});
      return result;
    });
  }
  async accept(revision, token, signal, validate=()=>{}) {
    return this.exclusive(async()=>{
      const callerValidate=validate,generation=this.generation;
      validate=()=>{callerValidate();if(generation!==this.generation)throw Error('Execution ownership ended');};
      if (!this.working || this.state !== 'prepared' || revision !== this.revision) {const error=`Accept requires the current prepared revision: requested ${revision}, current ${this.revision}, state ${this.state}`;throw Error(error);}
      signal?.throwIfAborted();validate();
      if(!this.reviewed || this.reviewed.revision!==revision || this.reviewed.token!==token)throw Error('Accept requires the current live review token; request review first');
      signal?.throwIfAborted();validate();
      if(!this.working||revision!==this.revision||this.reviewed?.token!==token)throw Error('Acceptance invalidated');
      const review=this.reviewed;this.reviewed=null;
      const trace = review.trace,loss=this.working.loss?structuredClone(this.working.loss):null;
      this.state = 'replaying';
      const executionController=new AbortController();this.executionController=executionController;
      signal=signal?AbortSignal.any([signal,executionController.signal]):executionController.signal;
      let result,executionError,replayStarted=false;
      try {
        try {
          // planned: this execution records its step plan before any intent.
          // What the copy could not complete is part of what was accepted.
          await this.record({kind:'accept-intent',...this.eventStatus(),planned:true,preparedCalls:review.calls.map(({outcome,...call})=>structuredClone(call)),review:{token:review.token,revision:review.revision,capturedAt:review.capturedAt},trace,...(loss?{loss,network:structuredClone(this.working.network)}:{})});
          signal?.throwIfAborted();validate();
          replayStarted=true;result=await this.live.replay(trace,this.working,{signal,validate,record:event=>this.record({...event,attempt:this.id})});
        }catch(error){executionError=error instanceof Error?error:Error(String(error));}
        const calls=review.calls.map(({outcome,...call})=>structuredClone(call)),endedAt=Date.now();
        const replay=executionError?executionError.replay??{outcome:replayStarted?'uncertain':'nothing_sent',sent:0,steps:[]}:result;
        // Every step acknowledged is all_sent even when a stop or an error reply
        // ended the replay; the receipt keeps that error.
        const outcome=executionError?replay.outcome:'all_sent',facts=replay?.steps?receiptFacts(replay.steps,replay.total??replay.steps.length):null;
        const counts=facts?{total:facts.total,issued:facts.issued,acknowledged:facts.acknowledged,uncertainSteps:facts.uncertainSteps,neverIssuedSteps:facts.neverIssuedSteps}:{};
        this.state=outcome==='uncertain'?'uncertain':outcome==='all_sent'?'accepted':'stopped';

        if(!executionError){
          this.lastResolution={action:'accept',attempt:this.id,state:'accepted',liveReplay:'completed',outcome:'all_sent',...counts,summary:'Operations finished live. Task outcome still requires evidence.',calls,lastWorkingOutcome:this.calls.at(-1)?.outcome??null,result:withoutReplies(withReplyPreviews(result)),...(loss?{loss}:{}),endedAt};
        }else{
          this.lastResolution={action:'accept',attempt:this.id,state:this.state,liveReplay:liveReplayOf[outcome]??'uncertain',outcome,...counts,replay:withoutReplies(withReplyPreviews(replay)),calls,lastWorkingOutcome:this.calls.at(-1)?.outcome??null,error:executionError.message,...(replay.refused?{refused:replay.refused}:{}),...(loss?{loss}:{}),endedAt,warning:'Preserve execution facts. Reset cannot undo effects. Reconcile with live evidence before retrying.'};
          executionError.replay=replay;
        }
        this.retainReceipt();
        // Live reply payloads are in their own replay-result records, not here.
        try{await this.record({kind:this.state,...this.decisionStatus(),endedAt,...(executionError?{error:executionError.message}:{})});}
        catch(error){this.lastResolution.persistenceError=error.message;this.retainReceipt();if(!executionError){error.replay=result;executionError=error;}}
        if(executionError)throw executionError;
        return result;
      }finally{if(this.executionController===executionController)this.executionController=null;await this.disposeWorking();}

    });
  }
  async reset() {
    return this.exclusive(async () => {
      const decision = {action:'reset', attempt:this.id ?? null, state:this.working?'discarded':'empty',
        liveReplay:this.working?'not_started':this.lastResolution?.liveReplay??'not_started',
        calls:this.calls.map(({outcome,...call})=>structuredClone(call)),lastWorkingOutcome:this.calls.at(-1)?.outcome??null,
        summary:this.working?'Discarded the prepared batch.':'No prepared batch.'};
      await this.record({kind:'reset', ...this.eventStatus(), state:'empty', view:'live', review:null,
        operations:0, revision:this.revision+1, lastResolution:decision});
      await this.disposeWorking();
      this.reviewed=null;
      this.state='empty';
      this.revision++;
      this.lastResolution=decision;
      return this.status();
    });
  }
  // Stop, caps, turn end and shutdown end a preparation without acceptance.
  // That ending is a recorded fact; an execution already under way keeps its
  // own receipt instead.
  async close(cause='closed before acceptance') {
    this.executionController?.abort(Error('Execution ownership ended'));this.generation++;this.revision++;this.reviewed=null;
    for(const wake of this.cleanupWaiters)wake();
    const copy=this.state==='prepared'&&this.working,discarded=copy?this.id:this.preparing?.id;
    // A preparation still being forked has no calls of its own yet.
    const calls=copy?this.calls.map(({outcome,...call})=>structuredClone(call)):[],lastWorkingOutcome=copy?this.calls.at(-1)?.outcome??null:null;
    this.preparing=null;
    if(discarded){
      if(!copy){this.calls=[];this.traceCalls=[];}
      this.id=discarded;this.state='discarded';
      this.lastResolution={action:'discard',attempt:discarded,state:'discarded',liveReplay:'not_started',outcome:'nothing_sent',cause,summary:`Discarded preparation (${cause}). None of its recorded commands were replayed live.`,calls,lastWorkingOutcome};
    }
    await this.disposeWorking();
    // A failed record poisons the journal for later work; Stop still completes.
    if(discarded)await this.record({kind:'discarded',...this.decisionStatus(),cause}).catch(()=>{});
  }
}
