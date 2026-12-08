import fs from 'node:fs/promises';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {createVMPair} from './pair.mjs';

export async function vmHost(machine,{directory,createPair=createVMPair}){
 const pair=await createPair({machine,directory});let owner,reviewView,sequence=0;
 const copyImages=async(run,result)=>{for(const image of result.images??[]){if(!image.data)continue;const target=path.join(run.workspace,'vm-'+randomUUID()+'.png');await fs.writeFile(target,Buffer.from(image.data,'base64'));image.path=target;delete image.data;}return result;};
 // Only the host pairs views and labels their origin.
 const stamp=(result,origin,capturedAt)=>{
  delete result.prepared;
  result.provenance={origin,capturedAt,sequence:++sequence};
  return result;
 };
 const captureReview=async(run,revision)=>{
  if(owner!==run||run.closed)throw Error('Wrong VM owner');reviewView=null;const at=Date.now();
  const result=await pair.attempt.review(revision);
  if(owner!==run||run.closed){await pair.attempt.close('turn ended during review');throw Error('Review owner changed');}
  const live=stamp(await copyImages(run,result.current),'live-review',at);
  live.prepared=stamp(await copyImages(run,result.prepared),'working',at);reviewView=live;
  return pair.attempt.status().review;
 };
 return {
  async begin(run){if(owner&&owner!==run)throw Error('VM browser already owned');owner=run;reviewView=null;},
  async agent(run,request){
   if(owner!==run||run.closed)throw Error('VM run is not active');
   if(request.fn==='observe'){
    if(reviewView)return reviewView;
    const at=Date.now();
    const current=pair.attempt.status();
    if(current.state==='prepared'&&current.preparedCalls.length){
     try{await captureReview(run,current.revision);return reviewView;}
     catch(error){
      if(owner!==run||run.closed)throw error;
      // No approval from a failed capture. Keep the working evidence available
      // so the model can reset or request a fresh review itself.
      reviewView=null;const result=await pair.attempt.execute(request);
      if(result.value)result.value.tree='Fresh live review unavailable: '+error.message+'\n'+result.value.tree;
      return stamp(await copyImages(run,result),'working',at);
     }
    }
    // Observation alone never creates a copy. Only proposed browser actions do.
    // Live receives a fixed observation, never caller-supplied executable code.
    const result=await machine.request('/execute',{fn:'observe',args:request.args,...(request.timeout?{timeout:request.timeout}:{})});
    return stamp(await copyImages(run,result),'live',at);
   }
   reviewView=null;return copyImages(run,await pair.attempt.execute(request));
  },
  async execute(run,request){if(owner!==run||run.closed)throw Error('VM run is not active');reviewView=null;return copyImages(run,await pair.attempt.execute(request));},
  async workingStatus(){return pair.attempt.status();},
  workingReview:captureReview,
  async workingAccept(run,revision,token,decisionEpoch){
   if(owner!==run)throw Error('Wrong VM owner');
   if(decisionEpoch!==run.epoch)throw Error('Decision superseded by a new user instruction');
   try{return await pair.attempt.accept(revision,token,run.controller.signal,()=>{if(owner!==run||run.closed||run.epoch!==decisionEpoch)throw Error('Review superseded by steering or cancellation');});}
   finally{reviewView=null;}
  },
  async workingEvidence(run,attempt,step){if(owner!==run||run.closed)throw Error('Wrong VM owner');return pair.executionEvidence(attempt,step);},
  async workingReset(run){if(owner!==run)throw Error('Wrong VM owner');reviewView=null;
   const result=await pair.attempt.reset();return result;},
  // After a stop no preparation remains: the next view is live, not a new copy.
  async stop(run,cause='Stop'){if(owner===run){reviewView=null;await (pair.interrupt?.(cause)??pair.attempt.close(cause));}},
  async release(cause='turn ended'){reviewView=null;await pair.attempt.close(cause);owner=null;},
  async close(){await pair.close();},
 };
}
