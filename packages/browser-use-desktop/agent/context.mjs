// A bounded, editable workspace. The journal is the archive, never a rolling prompt.
import {liveReceipt} from './executions.mjs';

export class ContextRenderer {
  constructor(settings, {countTokens, readImage}) {
    Object.assign(this, {settings, countTokens, readImage, previous: null});
  }
  async render({instructions, transcript, snapshots, workspace = {}, runtimeStatus = {}, signal}) {
    signal?.throwIfAborted();
    transcript = transcript.map((e,i)=>({...e,seq:e.seq??i+1}));
    workspace = {notes:'',evidence:[],...workspace};
    const current = transcript.findLast(e=>e.kind==='observation');
    const proposal=transcript.findLast(e=>e.kind==='proposal'&&e.submissionId===runtimeStatus.lastSubmission?.id);
    const shown = current && snapshots(current.snapshotId);
    const paired = shown?.meta?.preparedSnapshotId;
    const ids = [...new Set([current?.snapshotId,paired,...workspace.evidence.filter(e=>e.source==='snapshot').map(e=>e.snapshotId)].filter(id=>id!==undefined))];
    const images = new Map(), cuts = new Map();
    for(const id of ids){const s=snapshots(id);if(s?.screenshot)images.set(id,`data:image/png;base64,${await this.readImage(s.screenshot.path)}`);}
    const observation = id => {
      const s=snapshots(id);if(!s)return [{type:'text',text:'Observation unavailable'}];
      const tree=s.tree??'', lines=tree.split('\n'), kept=cuts.get(id);
      return [{type:'text',text:`Observation ${s.id} · ${s.provenance?.origin??'live'} · ${s.url} · ${s.title}\n${s.meta?.tabs?'Open tabs in this observation: '+JSON.stringify(s.meta.tabs)+'\n':''}${kept===undefined?tree:lines.slice(0,kept).join('\n')+'\n[remaining tree lines omitted to fit context]'}${s.unstable?'\n[page changed during capture]':''}`},
        ...(images.has(id)?[{type:'image_url',image_url:{url:images.get(id)}}]:[])];
    };
    const build = () => {
      const phase=runtimeStatus.phase??(paired?'review':shown?.provenance?.origin==='working'?'unavailable':'live');
      const view=[
        ...(paired?[{type:'text',text:'View: CLONE — result of the pending rehearsal. These actions HAVE NOT run live.'},...observation(paired)]:[]),
        {type:'text',text:phase==='unavailable'?'View: clone only; live review unavailable. Observe again or discard.':'View: LIVE — current browser UI and action targets. Earlier observed facts remain in Notes/Evidence.'},
        ...(current?observation(current.snapshotId):[{type:'text',text:'Not yet observed'}]),
      ];
      const evidence=[{type:'text',text:'Evidence: selected archive entries; historical references are not current targets.'}];
      for(const e of workspace.evidence){
        evidence.push({type:'text',text:`Evidence ${e.handle}: ${e.source}`});
        evidence.push(...(e.source==='snapshot'?observation(e.snapshotId):[{type:'text',text:JSON.stringify(e.content)}]));
      }
      const messages=[
        {role:'system',content:instructions},
        {role:'user',content:transcript.filter(e=>e.kind==='user').map((e,i)=>`${i?'User update':'Objective'}: ${e.text}`).join('\n')},
        {role:'assistant',content:`My Notes (editable memory: sourced facts, pending feedback, plans):\n${workspace.notes||'(empty)'}`},
        {role:'user',content:evidence},
        {role:'user',content:activeWork({...runtimeStatus,intent:proposal?.intent},phase,transcript.filter(e=>e.seq>(current?.seq??0)))},
        {role:'user',content:view},
      ];
      return messages;
    };
    const budget=this.settings.contextAllocation-this.settings.maxOutputTokens;
    const fits=async messages=>await this.countTokens(messages,{signal})<=budget;
    let messages=build();
    // Trim only complete tree lines. Paired screenshots and action outcomes stay together.
    for(const id of ids.sort((a,b)=>(snapshots(b)?.tree?.length??0)-(snapshots(a)?.tree?.length??0))){
      if(await fits(messages))break;
      let low=0,high=(snapshots(id)?.tree??'').split('\n').length-1;
      cuts.set(id,0);messages=build();if(!await fits(messages))continue;
      while(low<high){const mid=Math.ceil((low+high)/2);cuts.set(id,mid);if(await fits(build()))low=mid;else high=mid-1;}
      cuts.set(id,low);messages=build();
    }
    if(!await fits(messages))throw Object.assign(Error(`Context exceeds the ${budget}-token input budget; shorten notes/evidence or increase allocation`),{code:'CONTEXT_OVERFLOW'});
    signal?.throwIfAborted();
    const serialized=JSON.stringify(messages), firstChange=this.previous===null?0:commonPrefixLength(this.previous,serialized);
    this.previous=serialized;
    const specs=[{name:'instructions',from:0,to:1},{name:'notes',from:2,to:2},{name:'evidence',from:3,to:3},{name:'work',from:4,to:4},{name:'current',from:5,to:5}];
    return {messages,regions:regionsFor(messages,specs),boundaries:specs.slice(0,-1).map(r=>({name:r.name,messages:r.to+1})),firstChange,firstChangeUnit:'json_utf16',dropped:0};
  }
}

function activeWork(status,phase,recent){
  const preview=status.preview??{}, resolution=preview.lastResolution;
  const lines=['Active work:', phase==='review'?'REVIEW: A rehearsed proposal is pending. Critique it against the objective and source facts. Browser decisions: accept or discard. Workspace edits remain available.':phase==='unavailable'?'Review unavailable: observe again or discard; workspace edits remain available.':'LIVE: Current browser observation. Propose actions, edit the workspace, or finish.'];
  if(status.intent)lines.push('Intended result of the latest proposal: '+status.intent);
  const submission=status.lastSubmission;
  if(submission){
    lines.push('Latest proposal and CLONE outcomes (not proof of live success):');
    for(const [index,item] of (submission.interactions??[]).entries()){
      let result=item.detail;try{result=JSON.parse(result)}catch{}
      const action=item.interaction??item;
      lines.push(`Action ${index+1}: ${action.type}${action.code?'\n'+action.code:' '+JSON.stringify(action)}`);
      lines.push('Rehearsal status: '+item.state);
      if(result?.error||result?.refused)lines.push('Rehearsal error: '+(result.error??result.refused));
      const output=result?.detail??result;
      if(output!==undefined)lines.push('Rehearsal output:\n'+(typeof output==='string'?output:JSON.stringify(output)));
    }
    if(submission.stopReason)lines.push('Rehearsal stopped: '+submission.stopReason);
  }
  if(preview.preparedCalls?.some(c=>c.afterLoss))lines.push('afterLoss: some calls were prepared after the clone lost a server response.');
  if(!submission&&preview.preparedCalls?.length)lines.push('Pending proposal: '+JSON.stringify(preview.preparedCalls));
  const receipt=preview.receipts?.at(-1);
  if(receipt&&phase==='live')lines.push('Latest LIVE execution receipt (delivery is not task success): '+JSON.stringify(receiptForWorkspace(receipt)));
  if(resolution&&(phase==='live'||resolution.attempt===preview.attempt)){
    lines.push('Last transition: '+JSON.stringify(Object.fromEntries(['action','state','outcome','liveReplay','error','summary','cause'].filter(k=>resolution[k]!==undefined).map(k=>[k,resolution[k]]))));
    if(!submission&&resolution.attempt===preview.attempt&&resolution.lastWorkingOutcome)lines.push('Previous CLONE outcome: '+JSON.stringify(resolution.lastWorkingOutcome));
  }
  for(const error of status.workspaceErrors??[])lines.push('Workspace edit error: '+error);
  if(status.viewChange&&(status.viewChange.success===false||status.viewChange.reason))lines.push('Transition result: '+JSON.stringify(status.viewChange));
  const unresolved=status['Unresolved attempts (do not replay automatically)'];
  if(unresolved?.length)lines.push('Unresolved delivery; do not automatically replay: '+JSON.stringify(unresolved));
  const error=recent.findLast(e=>e.kind==='error');
  if(error)lines.push(`Latest decision error (${error.code}): ${error.message}`);
  for(const e of recent.filter(e=>e.kind==='results'))for(const line of e.lines??[])lines.push('Workspace result: '+line);
  return lines.join('\n');
}

// Show browser-returned values and failures; transport bookkeeping stays in the archive.
// This is protocol projection, not a website success classifier.
function receiptForWorkspace(receipt){
  const {steps,...summary}=liveReceipt(receipt);
  const results=[];
  for(const step of steps){
    let reply=step.reply;try{reply=JSON.parse(reply)}catch{}
    const value=reply?.result?.value, exception=reply?.exceptionDetails??reply?.result?.exceptionDetails;
    if(step.afterLoss||step.error||reply?.error||exception||value!==undefined||step.delivery!=='acknowledged')results.push({step:step.index,call:step.call,delivery:step.delivery,...(step.error||reply?.error?{error:step.error??reply.error}:{}),...(exception?{exception}:{}),...(value!==undefined?{value}:{}),...(step.afterLoss?{afterLoss:true}:{})});
  }
  return {...summary,results};
}

// Character spans of each message inside JSON.stringify(messages), which is
// '[' + the messages joined by ',' + ']'.
function regionsFor(messages, specs) {
  const spans = [];
  let offset = 1;
  for (const m of messages) {
    const length = JSON.stringify(m).length;
    spans.push({start: offset, end: offset + length});
    offset += length + 1;
  }
  return specs.map(({name,from,to})=>({name,start:spans[from].start,end:spans[to].end}));
}

function commonPrefixLength(a, b) {
  const n = Math.min(a.length, b.length);
  let i = 0;
  while (i < n && a.charCodeAt(i) === b.charCodeAt(i)) i++;
  return i;
}
